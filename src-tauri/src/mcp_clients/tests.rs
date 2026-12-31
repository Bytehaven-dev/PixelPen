use super::*;
use std::fs;

const EXE: &str = if cfg!(windows) {
    "C:/绘画 Studio/PixelPen.exe"
} else {
    "/opt/绘画 Studio/PixelPen"
};
const OLD: &str = if cfg!(windows) {
    "E:/old/PixelPen.exe"
} else {
    "/old/PixelPen"
};

#[cfg(windows)]
#[test]
fn stale_processes_are_hints_only_for_identifiable_older_clients() {
    let report = "codex 1.5.2\r\ncodex 1.7.4\ncodex 1.7.5\nantigravity 1.7.10\ndshDesktop 1.7.1\nnode 1.0.0\nunknown\n";
    assert_eq!(
        running::older_clients(report, "1.7.5"),
        [Client::Codex, Client::Codex, Client::DshDesktop]
    );
    assert!(running::older_clients("codex 1.2\ncodex 1.6.1.extra", "1.7.5").is_empty());
}

fn sandbox(dir: &Path, client: Client) -> Target {
    Target {
        client,
        path: dir.join("nested").join("config"),
        installed: true,
        ambiguous: false,
    }
}

#[test]
fn registration_round_trips_new_and_existing_files_with_no_settings_in_ipc() {
    for (client, template) in [
        (
            Client::Codex,
            "\u{feff}# comment\r\nmodel='example'\r\n[mcp_servers.other]\r\ncommand='foreign'\r\n",
        ),
        (
            Client::Antigravity,
            "\u{feff}{ // keep\r\n  \"mcpServers\": {\"other\":{\"command\":\"foreign\"},},\r\n}\r\n",
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let t = sandbox(dir.path(), client);
        let mut state = Registry::default();
        let initial = state.info(&t, EXE);
        assert!(initial.can_configure && !initial.has_config);
        state
            .change(&t, EXE, &initial.revision, Action::Configure)
            .unwrap();
        let done = state.info(&t, EXE);
        assert!(done.can_undo && done.entry == Entry::Ready);
        assert_eq!(
            state.change(&t, EXE, &initial.revision, Action::Configure),
            Err(Failure::Changed)
        );
        state.change(&t, EXE, &done.revision, Action::Configure).unwrap();
        state.change(&t, EXE, &done.revision, Action::Undo).unwrap();
        assert!(!t.path.exists());
        for text in [
            String::new(),
            template.to_owned(),
            t.updated(template, OLD).unwrap(),
        ] {
            fs::write(&t.path, &text).unwrap();
            let row = state.info(&t, EXE);
            assert!(row.can_configure);
            assert!(!serde_json::to_string(&row).unwrap().contains("foreign"));
            state.change(&t, EXE, &row.revision, Action::Configure).unwrap();
            let after = fs::read_to_string(&t.path).unwrap();
            if !text.is_empty() {
                assert!(after.starts_with('\u{feff}') && after.contains("foreign"));
                if row.entry == Entry::Outdated {
                    assert_eq!(after, text.replace(OLD, EXE));
                }
            }
            let latest = state.info(&t, EXE);
            state.change(&t, EXE, &latest.revision, Action::Undo).unwrap();
            assert_eq!(fs::read_to_string(&t.path).unwrap(), text);
        }
    }
}

#[test]
fn external_edits_block_stale_apply_and_undo_and_never_leak_to_other_clients() {
    let dir = tempfile::tempdir().unwrap();
    let t = sandbox(dir.path(), Client::Codex);
    let mut state = Registry::default();
    let initial = state.info(&t, EXE);
    let other = sandbox(dir.path(), Client::Antigravity);
    assert_eq!(
        state.change(&other, EXE, &initial.revision, Action::Configure),
        Err(Failure::Changed)
    );
    state
        .change(&t, EXE, &initial.revision, Action::Configure)
        .unwrap();
    let done = state.info(&t, EXE);
    let external = "# edited by user\n";
    fs::write(&t.path, external).unwrap();
    assert!(!state.info(&t, EXE).can_undo);
    for action in [Action::Configure, Action::Undo] {
        assert_eq!(
            state.change(&t, EXE, &done.revision, action),
            Err(Failure::Changed)
        );
        assert_eq!(fs::read_to_string(&t.path).unwrap(), external);
    }
    assert_eq!(storage::publish(&t.path, None, Some("no")), Err(Failure::Changed));
    let stale = storage::read(&t.path).unwrap();
    fs::rename(&t.path, dir.path().join("moved")).unwrap();
    fs::write(&t.path, external).unwrap();
    assert_eq!(
        storage::publish(&t.path, stale.as_ref(), None),
        Err(Failure::Changed)
    );
    assert_eq!(fs::read_to_string(&t.path).unwrap(), external);
}

#[test]
fn broken_disabled_and_unrecognized_targets_are_not_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    let mut state = Registry::default();
    let mut t = sandbox(dir.path(), Client::Codex);
    t.installed = false;
    let row = state.info(&t, EXE);
    assert!(!row.can_configure);
    assert_eq!(
        state.change(&t, EXE, &row.revision, Action::Configure),
        Err(Failure::Blocked)
    );
    assert!(!t.path.exists());
    fs::create_dir_all(t.path.parent().unwrap()).unwrap();
    for text in [
        "[",
        "[mcp_servers.pixelpen]\nenabled=false",
        "[mcp_servers.pixelpen]\ncommand='custom'",
    ] {
        fs::write(&t.path, text).unwrap();
        let row = state.info(&t, EXE);
        assert!(!row.can_configure);
        assert!(state.change(&t, EXE, &row.revision, Action::Configure).is_err());
        assert_eq!(fs::read_to_string(&t.path).unwrap(), text);
    }
    assert!(!is_stable_exe("pixelpen.exe"));
    assert!(!is_stable_exe(&EXE.replace("PixelPen", "uninstall")));
}

#[test]
fn profile_selection_respects_old_config_global_patches_and_unknown_versions() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let dsh_home = home.join("my DSH");
    let profile = dsh_home.join("profiles/desktop");
    let scan = |version: &str| {
        let detected = discovery::Detected {
            codex: true,
            antigravity: true,
            dsh_version: Some(version.to_string()),
        };
        targets(home, home.join("custom"), dsh_home.clone(), detected, EXE)
    };
    assert_eq!(scan("0.4.0-rc.2")[0].path, home.join("custom/config.toml"));
    assert!(scan("0.4.0-rc.2")[2].ambiguous);
    fs::create_dir_all(&profile).unwrap();
    assert!(scan("")[2].ambiguous);
    let ready = scan("0.4.0-rc.2");
    assert_eq!(ready.len(), 3);
    assert!(!ready[2].ambiguous);
    fs::create_dir_all(dsh_home.join("profiles/web")).unwrap();
    fs::write(dsh_home.join("cordis.patch.yml"), dsh::set("", EXE).unwrap()).unwrap();
    let legacy = home.join(".gemini/antigravity");
    fs::create_dir_all(&legacy).unwrap();
    fs::write(legacy.join("mcp_config.json"), "{}").unwrap();
    let blocked = scan("0.4.0-rc.2");
    assert_eq!(blocked.len(), 4);
    assert!(blocked[1..].iter().all(|t| t.ambiguous));
}

#[test]
fn locked_files_and_hard_links_remain_intact() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("config");
    fs::write(&path, "original").unwrap();
    let expected = storage::read(&path).unwrap();
    let open = fs::File::open(&path).unwrap();
    open.try_lock().unwrap();
    assert!(storage::publish(&path, expected.as_ref(), Some("updated")).is_err());
    drop(open);
    fs::hard_link(&path, temp.path().join("second-name")).unwrap();
    assert_eq!(storage::read(&path), Err(Failure::UnsafeFile));
    assert_eq!(fs::read_to_string(path).unwrap(), "original");
}

#[test]
fn invalidated_identity_cannot_be_used_to_delete_a_replacement() {
    let temp = tempfile::tempdir().unwrap();
    let t = sandbox(temp.path(), Client::Antigravity);
    let mut state = Registry::default();
    let row = state.info(&t, EXE);
    state.change(&t, EXE, &row.revision, Action::Configure).unwrap();
    let created = state.info(&t, EXE);
    assert!(created.can_undo);
    let detached = temp.path().join("previous");
    fs::rename(&t.path, &detached).unwrap();
    fs::copy(&detached, &t.path).unwrap();
    assert!(!state.info(&t, EXE).can_undo);
    assert_eq!(
        state.change(&t, EXE, &created.revision, Action::Undo),
        Err(Failure::Changed)
    );
    assert_eq!(fs::read(&t.path).unwrap(), fs::read(detached).unwrap());
}
