use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use crate::exporters::{ExportOptions, PaletteMode};
use crate::importers::{aseprite, extension, read_limited};
use crate::project_io::{open_project, write_project, FileResult};
use crate::schema::{
    BatchSyncStatus, EngineOptions, ExportProfile, ExportTarget, LayerSplit, MacroDef,
    PackingLayout, PackingOptions, PROJECT_EXTENSION,
};
use crate::sync::{run_profile, run_profiles, sync_workspace, ExportResult};
use crate::{lint, macro_runner};

const USAGE: &str = "\
Usage: PixelPen --cli export <project.pxp> <selection>
       PixelPen --cli batch-export <dir> [--all-profiles] [--changed-only]
       PixelPen --cli import-aseprite <in.aseprite> --out <out.pxp>
       PixelPen --cli validate <path> --rules <rules.json>
       PixelPen --cli inspect <project.pxp>
       PixelPen --cli run-macro <path> --macro <macro.json>

Selections:
  --all-profiles
  --profile <saved name or ID>
  --target <target> --out <directory>

Targets: godot-spriteframes, godot-tileset, unity-2d, unreal-paper2d,
         aseprite-json, tiled-tsx, png-sheet, png-sequence, gif, apng, webp,
         tiled-tmx, godot-tilemap, ldtk-json

Temporary profile flags:
  --trim --dedup --extrude <px> --padding <px> --scale <1-8>
  --layout <packed|grid|stripH|stripV> --columns <count> --pot --square
  --layer-split <merged|byTopLevelLayer|byTag|bySlotItem> --ppu <number> --res-prefix <path>
  --name <base name>

One-shot options:
  --palette-mode <diffuse|variants|lut> --variant <id>
  --aseprite-format <hash|array> --frame <zero-based index>

Relative output directories are based on the project file's directory.
Outputs are reported as JSON. Exit 0 indicates success, 1 export failure, and 2 invalid arguments.
";

enum Command {
    Help,
    Export {
        project: PathBuf,
        selection: ProfileSelection,
        options: ExportOptions,
    },
    BatchExport {
        root: PathBuf,
        all_profiles: bool,
        changed_only: bool,
    },
    ImportAseprite {
        input: PathBuf,
        output: PathBuf,
    },
    Validate {
        path: PathBuf,
        rules: PathBuf,
    },
    Inspect {
        path: PathBuf,
    },
    Macro {
        path: PathBuf,
        definition: PathBuf,
    },
}

enum ProfileSelection {
    All,
    Named(String),
    Temporary(ExportProfile),
}

pub fn run(
    args: impl IntoIterator<Item = OsString>,
    stdout: &mut impl Write,
    stderr: &mut impl Write,
) -> i32 {
    let command = match parse(args) {
        Ok(command) => command,
        Err(error) => {
            let _ = writeln!(stderr, "{error}\n\n{USAGE}");
            return 2;
        }
    };
    match command {
        Command::Help => i32::from(stdout.write_all(USAGE.as_bytes()).is_err()),
        Command::Export {
            project,
            selection,
            options,
        } => match execute(&project, selection, &options) {
            Ok(results) => write_report(
                stdout,
                stderr,
                &results,
                results.iter().any(|result| !result.success),
            ),
            Err(error) => {
                let _ = writeln!(stderr, "{error}");
                1
            }
        },
        workflow => {
            let (report, failed) = match execute_workflow(workflow) {
                Ok(result) => result,
                Err(error) => (json!({"success":false,"error":error.to_string()}), true),
            };
            write_report(stdout, stderr, &report, failed)
        }
    }
}

fn write_report(
    stdout: &mut impl Write,
    stderr: &mut impl Write,
    value: &impl serde::Serialize,
    failed: bool,
) -> i32 {
    if let Err(error) = serde_json::to_writer_pretty(&mut *stdout, value) {
        let _ = writeln!(stderr, "Could not write the CLI report: {error}");
        return 1;
    }
    if writeln!(stdout).and_then(|()| stdout.flush()).is_err() {
        return 1;
    }
    i32::from(failed)
}

fn execute_workflow(command: Command) -> FileResult<(Value, bool)> {
    match command {
        Command::BatchExport {
            root,
            all_profiles,
            changed_only,
        } => {
            let report = sync_workspace(&root, changed_only, all_profiles)?;
            let failed = report
                .entries
                .iter()
                .any(|entry| entry.status == BatchSyncStatus::Failed);
            Ok((serde_json::to_value(report)?, failed))
        }
        Command::ImportAseprite { input, output } => {
            let project = aseprite::import(&input)?;
            if let Some(dir) = output.parent().filter(|dir| !dir.as_os_str().is_empty()) {
                std::fs::create_dir_all(dir)?;
            }
            write_project(&output, &project)?;
            Ok((
                json!({"success":true, "input":input, "output":output, "version":project.manifest.version,
                "frameCount":project.manifest.frames.len(), "layerCount":project.manifest.layers.len()}),
                false,
            ))
        }
        Command::Validate { path, rules } => {
            let rules = lint::read_rules(&rules)?;
            let projects = lint::validate(&path, &rules)?;
            let failed = projects
                .iter()
                .any(|project| !project.violations.is_empty() || project.truncated);
            Ok((json!({"success":!failed,"projects":projects}), failed))
        }
        Command::Inspect { path } => Ok((lint::inspect(&path)?, false)),
        Command::Macro { path, definition } => {
            let definition: MacroDef =
                serde_json::from_slice(&read_limited(&definition, 1024 * 1024)?)?;
            let mut entries = Vec::new();
            let mut failed = false;
            for path in lint::project_paths(&path)? {
                let result = open_project(&path).and_then(|mut project| {
                    macro_runner::execute(&mut project, &definition, Some(&path), true)
                });
                match result {
                    Ok(exports) => {
                        let success = exports.iter().all(|result| result.success);
                        failed |= !success;
                        entries.push(json!({"path":path,"success":success,"exports":exports}));
                    }
                    Err(error) => {
                        failed = true;
                        entries
                            .push(json!({"path":path,"success":false,"error":error.to_string()}));
                    }
                }
            }
            Ok((json!({"success":!failed,"entries":entries}), failed))
        }
        Command::Export { .. } | Command::Help => {
            unreachable!("export and help are handled by run")
        }
    }
}

fn execute(
    path: &Path,
    selection: ProfileSelection,
    options: &ExportOptions,
) -> Result<Vec<ExportResult>, String> {
    if !extension(path, PROJECT_EXTENSION) {
        return Err("The CLI export input must be a .pxp project.".into());
    }
    let project = open_project(path).map_err(|error| format!("{}: {error}", path.display()))?;
    let profiles = &project.manifest.export_profiles;
    let project_path = Some(path);
    match selection {
        ProfileSelection::All if profiles.is_empty() => {
            Err("The project has no saved export profiles.".into())
        }
        ProfileSelection::All => Ok(run_profiles(&project, profiles, project_path, options)),
        ProfileSelection::Named(value) => {
            let mut matches = profiles
                .iter()
                .filter(|profile| profile.id == value || profile.name == value);
            let profile = matches
                .next()
                .ok_or_else(|| format!("No export profile named {value:?}."))?;
            if matches.next().is_some() {
                return Err(format!(
                    "More than one export profile matches {value:?}; use its unique ID."
                ));
            }
            Ok(vec![run_profile(&project, profile, project_path, options)])
        }
        ProfileSelection::Temporary(profile) => {
            Ok(vec![run_profile(&project, &profile, project_path, options)])
        }
    }
}

fn parse(args: impl IntoIterator<Item = OsString>) -> Result<Command, String> {
    let mut args: Vec<_> = args.into_iter().collect();
    if let Some(index) = args.iter().position(|arg| arg == "--cli") {
        args.remove(index);
    }
    let mut args = args.into_iter();
    let verb = args.next().ok_or("Expected an export command.")?;
    if is_help(&verb) {
        return Ok(Command::Help);
    }
    if verb != "export" {
        return parse_workflow(&verb, args.collect());
    }
    let project = args.next().ok_or("Expected a .pxp project path.")?;
    if is_help(&project) {
        return Ok(Command::Help);
    }
    let project = PathBuf::from(project);

    let mut all = false;
    let mut name = None;
    let mut target = None;
    let mut output_dir = None;
    let mut overrides = ExportOptions::default();
    let mut packing = PackingOptions {
        layout: PackingLayout::Packed,
        pot: false,
        square: None,
        columns: None,
        trim: false,
        padding: 1,
        extrude: 0,
        dedup: false,
        layer_split: LayerSplit::Merged,
        scale: 1,
    };
    let mut engine = EngineOptions::default();
    let mut base_name = String::new();
    let mut seen = HashSet::new();
    let mut has_temporary_flags = false;
    while let Some(flag) = args.next() {
        if is_help(&flag) {
            return Ok(Command::Help);
        }
        let flag = flag
            .into_string()
            .map_err(|_| "CLI flag names must be valid Unicode.")?;
        if !seen.insert(flag.clone()) {
            return Err(format!("{flag} was specified twice."));
        }
        let mut value = || {
            args.next()
                .ok_or_else(|| format!("Expected a value after {flag}."))?
                .into_string()
                .map_err(|_| format!("The value after {flag} must be valid Unicode."))
        };
        match flag.as_str() {
            "--all-profiles" => all = true,
            "--profile" => name = Some(value()?),
            "--target" => target = Some(enum_value(&flag, value()?)?),
            "--out" => output_dir = Some(value()?),
            "--palette-mode" => overrides.palette_mode = enum_value(&flag, value()?)?,
            "--variant" => overrides.variant_id = Some(value()?),
            "--aseprite-format" => overrides.aseprite_format = enum_value(&flag, value()?)?,
            "--frame" => overrides.frame = Some(number(&flag, &value()?)? as usize),
            _ => {
                has_temporary_flags = true;
                match flag.as_str() {
                    "--trim" => packing.trim = true,
                    "--dedup" => packing.dedup = true,
                    "--pot" => packing.pot = true,
                    "--square" => packing.square = Some(true),
                    "--extrude" => packing.extrude = number(&flag, &value()?)?,
                    "--padding" => packing.padding = number(&flag, &value()?)?,
                    "--scale" => packing.scale = number(&flag, &value()?)?,
                    "--columns" => packing.columns = Some(number(&flag, &value()?)?),
                    "--layout" => packing.layout = enum_value(&flag, value()?)?,
                    "--layer-split" => packing.layer_split = enum_value(&flag, value()?)?,
                    "--ppu" => {
                        engine.ppu = Some(
                            value()?
                                .parse::<f64>()
                                .ok()
                                .filter(|ppu| ppu.is_finite() && *ppu > 0.0)
                                .ok_or("--ppu requires a positive number.")?,
                        )
                    }
                    "--res-prefix" => engine.res_prefix = Some(value()?),
                    "--name" => base_name = value()?,
                    _ => return Err(format!("Unknown export argument {flag:?}.")),
                }
            }
        }
    }

    if overrides.variant_id.is_some() && overrides.palette_mode != PaletteMode::Diffuse {
        return Err("--variant requires diffuse palette mode.".into());
    }
    let selection = match (all, name, target, output_dir, has_temporary_flags) {
        (true, None, None, None, false) => ProfileSelection::All,
        (false, Some(name), None, None, false) => ProfileSelection::Named(name),
        (false, None, Some(target), Some(output_dir), _) => {
            if matches!(target, ExportTarget::TiledTsx | ExportTarget::GodotTileset
                | ExportTarget::TiledTmx | ExportTarget::GodotTilemap | ExportTarget::LdtkJson) {
                packing.layout = PackingLayout::Grid;
                if !seen.contains("--extrude") {
                    packing.extrude = 1;
                }
            }
            crate::atlas::validate_options(&packing)?;
            if output_dir.trim().is_empty() {
                return Err("The --out directory is empty.".into());
            }
            ProfileSelection::Temporary(ExportProfile {
                id: "cli".into(), name: "CLI export".into(), target, output_dir, base_name,
                packing_options: packing, engine_options: engine, auto_sync_on_save: false,
            })
        }
        _ => return Err("Use exactly one selection: --all-profiles, --profile <name>, or --target <target> --out <directory>.".into()),
    };
    Ok(Command::Export {
        project,
        selection,
        options: overrides,
    })
}

fn parse_workflow(verb: &OsStr, args: Vec<OsString>) -> Result<Command, String> {
    let known = matches!(
        verb.to_str(),
        Some("batch-export" | "import-aseprite" | "validate" | "inspect" | "run-macro")
    );
    if !known {
        return Err(format!("Unknown CLI command {verb:?}."));
    }
    if args.iter().any(|arg| is_help(arg)) {
        return Ok(Command::Help);
    }
    let (path, flags) = args
        .split_first()
        .ok_or("This command requires an input path.")?;
    if path.as_os_str().is_empty() || path.to_string_lossy().starts_with("--") {
        return Err("This command requires an input path before its flags.".into());
    }
    let path = PathBuf::from(path);
    let output = |name: &str| -> Result<PathBuf, String> {
        if flags.len() != 2
            || flags[0] != name
            || flags[1].is_empty()
            || flags[1].to_string_lossy().starts_with("--")
        {
            return Err(format!("Use {name} followed by a file path."));
        }
        Ok(PathBuf::from(&flags[1]))
    };
    Ok(match verb.to_str() {
        Some("batch-export") => {
            let mut all_profiles = false;
            let mut changed_only = false;
            for flag in flags {
                if flag == "--all-profiles" && !all_profiles {
                    all_profiles = true;
                } else if flag == "--changed-only" && !changed_only {
                    changed_only = true;
                } else {
                    return Err(format!(
                        "Unknown or duplicate batch-export argument {flag:?}."
                    ));
                }
            }
            Command::BatchExport {
                root: path,
                all_profiles,
                changed_only,
            }
        }
        Some("import-aseprite") => {
            let out = output("--out")?;
            if !(extension(&path, "ase") || extension(&path, "aseprite"))
                || !extension(&out, PROJECT_EXTENSION)
            {
                return Err("Use a .ase or .aseprite input and a .pxp output.".into());
            }
            Command::ImportAseprite {
                input: path,
                output: out,
            }
        }
        Some("validate") => Command::Validate {
            path,
            rules: output("--rules")?,
        },
        Some("run-macro") => Command::Macro {
            path,
            definition: output("--macro")?,
        },
        Some("inspect") => {
            if !flags.is_empty() || !extension(&path, PROJECT_EXTENSION) {
                return Err("Use inspect with a single .pxp path.".into());
            }
            Command::Inspect { path }
        }
        _ => unreachable!("the CLI verb was checked"),
    })
}

fn is_help(arg: &OsStr) -> bool {
    arg == "--help" || arg == "-h"
}

fn number(flag: &str, value: &str) -> Result<u32, String> {
    value
        .parse()
        .map_err(|_| format!("{flag} requires a non-negative integer."))
}

fn enum_value<T: DeserializeOwned>(flag: &str, value: String) -> Result<T, String> {
    serde_json::from_value(Value::String(value.clone()))
        .map_err(|_| format!("Invalid {flag} value: {value:?}."))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;

    fn parse_strings(args: &[&str]) -> Result<Command, String> {
        parse(args.iter().map(OsString::from))
    }

    #[test]
    fn cli_parses_target_flags_and_exclusive_saved_profile_selections() {
        let command = parse_strings(&[
            "--cli",
            "export",
            "hero.pxp",
            "--target",
            "godot-spriteframes",
            "--out",
            "test assets",
            "--trim",
            "--dedup",
            "--scale",
            "2",
            "--extrude",
            "1",
            "--pot",
        ])
        .unwrap();
        let Command::Export {
            project,
            selection: ProfileSelection::Temporary(profile),
            ..
        } = command
        else {
            panic!("unexpected CLI command");
        };
        assert_eq!(project, Path::new("hero.pxp"));
        assert_eq!(profile.target, ExportTarget::GodotSpriteframes);
        assert_eq!(profile.output_dir, "test assets");
        assert!(
            profile.packing_options.trim
                && profile.packing_options.dedup
                && profile.packing_options.pot
        );
        assert_eq!(profile.packing_options.scale, 2);
        assert_eq!(profile.packing_options.extrude, 1);
        assert!(parse_strings(&[
            "export",
            "hero.pxp",
            "--all-profiles",
            "--profile",
            "foo"
        ])
        .is_err());
        assert!(parse_strings(&["export", "hero.pxp", "--target", "unity-2d"]).is_err());
        assert!(
            matches!(parse_strings(&["export", "hero.pxp", "--profile", "foo"]).unwrap(),
            Command::Export { selection: ProfileSelection::Named(name), .. } if name == "foo")
        );
    }

    #[test]
    fn embedded_fox_exports_a_complete_godot_asset_set_through_the_cli() {
        let project = Path::new(env!("CARGO_MANIFEST_DIR")).join("assets/fox.pxp");
        let out = tempfile::tempdir().unwrap();
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let args = [
            OsString::from("--cli"),
            "export".into(),
            project.into_os_string(),
            "--target".into(),
            "godot-spriteframes".into(),
            "--out".into(),
            out.path().into(),
            "--trim".into(),
            "--dedup".into(),
            "--extrude".into(),
            "1".into(),
        ];
        assert_eq!(
            run(args, &mut stdout, &mut stderr),
            0,
            "{}",
            String::from_utf8_lossy(&stderr)
        );
        let result: Value = serde_json::from_slice(&stdout).unwrap();
        assert_eq!(result[0]["success"], true);
        let files: BTreeSet<_> = std::fs::read_dir(out.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(
            files,
            ["fox.png", "fox.tres", "fox.meta.json"]
                .into_iter()
                .map(OsString::from)
                .collect()
        );
        let png = image::open(out.path().join("fox.png"))
            .unwrap()
            .into_rgba8();
        assert!(png.pixels().any(|pixel| pixel.0[3] > 0));
        let metadata: Value =
            serde_json::from_slice(&std::fs::read(out.path().join("fox.meta.json")).unwrap())
                .unwrap();
        assert_eq!(metadata["frames"].as_array().unwrap().len(), 6);
        assert_eq!(
            metadata["frames"][0]["sourceSize"],
            serde_json::json!({"w": 48, "h": 48})
        );
        assert!(std::fs::read_to_string(out.path().join("fox.tres"))
            .unwrap()
            .starts_with("[gd_resource type=\"SpriteFrames\" format=3]"));
    }
}
