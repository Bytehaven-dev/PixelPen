//! Live traffic identifies a family, whereas a read-only verification is bound
//! to one profile, configuration revision and single-use challenge.
use super::{Client, ClientInfo, Entry};
use serde::Serialize;
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use uuid::Uuid;

const LIFETIME: Duration = Duration::from_secs(300);

impl Client {
    fn family(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
            Self::DshDesktop | Self::DshWeb => "dsh",
        }
    }
}

// Retain no arbitrary clientInfo names, even in memory.
pub(crate) fn known_family(value: &str) -> &'static str {
    [Client::Codex, Client::Antigravity, Client::DshDesktop]
        .into_iter()
        .map(Client::family)
        .find(|&family| family == value)
        .unwrap_or_default()
}

// The wall clock is for display only. Order and expire requests by the time
// they authenticated, even if a large request body takes longer to arrive.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Observation {
    pub(crate) at_ms: u64,
    pub(crate) mcp_version: Option<String>,
    #[serde(skip)]
    pub(crate) received: Instant,
}

impl Observation {
    pub(crate) fn recent(&self) -> bool {
        self.received.elapsed() < LIFETIME
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Outcome {
    Verified,
    UnknownClient,
    DifferentClient,
    DifferentVersion,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Receipt {
    pub outcome: Outcome,
    at_ms: u64,
    #[serde(skip)]
    received: Instant,
}

struct Challenge {
    id: Uuid,
    revision: String,
    started: Instant,
    receipt: Option<Receipt>,
}

#[derive(Default)]
pub(super) struct Checks {
    challenges: HashMap<Client, Challenge>,
    observed: HashMap<&'static str, Observation>,
}

impl Checks {
    pub fn start(&mut self, client: Client, revision: String) -> String {
        let id = Uuid::new_v4();
        self.challenges.insert(
            client,
            Challenge {
                id,
                revision,
                started: Instant::now(),
                receipt: None,
            },
        );
        id.to_string()
    }

    pub fn clear(&mut self, client: Client) {
        // Repairing a config does not restart the running MCP process.
        self.challenges.remove(&client);
    }

    // Return whether the GUI needs another scan. Repeated stream steps update
    // the timestamp but should not trigger config and process discovery each time.
    pub fn observe(&mut self, family: &'static str, seen: Observation, id: Option<Uuid>) -> bool {
        if !seen.recent() {
            return false;
        }
        let mut changed = false;
        if !family.is_empty() {
            let prior = self.observed.get(family);
            if prior.is_some_and(|old| old.received > seen.received) {
                return false;
            }
            changed = prior.is_none_or(|old| !old.recent() || old.mcp_version != seen.mcp_version);
            if changed {
                let obsolete = if seen.mcp_version.as_deref() == Some(env!("CARGO_PKG_VERSION")) {
                    Outcome::DifferentVersion
                } else {
                    Outcome::Verified
                };
                // Remove the whole consumed challenge. Clearing only its receipt
                // would let an old verification ID be used a second time.
                self.challenges.retain(|client, check| {
                    client.family() != family || check.receipt.is_none_or(|r| r.outcome != obsolete)
                });
            }
        }
        if let Some(id) = id {
            changed |= self.accept(id, family, &seen);
        }
        if !family.is_empty() {
            self.observed.insert(family, seen);
        }
        changed
    }

    fn accept(&mut self, id: Uuid, family: &str, seen: &Observation) -> bool {
        let Some(version) = &seen.mcp_version else {
            return false;
        };
        let Some((client, challenge)) = self.challenges.iter_mut().find(|(_, c)| c.id == id) else {
            return false;
        };
        if challenge.receipt.is_some()
            || seen.received < challenge.started
            || challenge.started.elapsed() >= LIFETIME
        {
            return false;
        }
        let outcome = if family.is_empty() {
            Outcome::UnknownClient
        } else if family != client.family() {
            Outcome::DifferentClient
        } else if version != env!("CARGO_PKG_VERSION") {
            Outcome::DifferentVersion
        } else {
            Outcome::Verified
        };
        challenge.receipt = Some(Receipt {
            outcome,
            at_ms: seen.at_ms,
            received: seen.received,
        });
        true
    }

    pub fn expire(&mut self) -> bool {
        let count = self.observed.len();
        self.observed.retain(|_, seen| seen.recent());
        let mut changed = self.observed.len() != count;
        self.challenges.retain(|_, check| {
            let since = check.receipt.map_or(check.started, |r| r.received);
            let expired = since.elapsed() >= LIFETIME;
            changed |= expired && check.receipt.is_some();
            !expired
        });
        changed
    }

    pub fn annotate(&mut self, rows: &mut [ClientInfo]) {
        self.expire();
        for row in rows {
            row.last_seen = self.observed.get(row.client.family()).cloned();
            row.receipt = self.receipt(row.client, &row.revision, row.entry);
        }
    }

    fn receipt(&mut self, client: Client, revision: &str, entry: Entry) -> Option<Receipt> {
        let check = self.challenges.get(&client)?;
        if entry == Entry::Ready && check.revision == revision {
            return check.receipt;
        }
        self.clear(client);
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CURRENT: &str = env!("CARGO_PKG_VERSION");
    const OLD: &str = "0.1.0";

    fn seen(at_ms: u64, version: &str) -> Observation {
        Observation {
            at_ms,
            mcp_version: Some(version.into()),
            received: Instant::now(),
        }
    }

    fn start(checks: &mut Checks, client: Client, revision: &str) -> Uuid {
        checks.start(client, revision.into()).parse().unwrap()
    }

    #[test]
    fn checks_bind_client_revision_and_single_use() {
        let mut checks = Checks::default();
        let codex = Client::Codex;
        let old = start(&mut checks, codex, "a");
        let id = start(&mut checks, codex, "a");
        let other = start(&mut checks, Client::Antigravity, "b");
        assert!(checks.observe("codex", seen(1, CURRENT), None));
        assert!(!checks.observe("codex", seen(2, CURRENT), Some(old)));
        assert!(!checks.observe("codex", seen(3, CURRENT), None));
        assert!(checks.observe("codex", seen(4, CURRENT), Some(other)));
        assert_eq!(
            checks
                .receipt(Client::Antigravity, "b", Entry::Ready)
                .unwrap()
                .outcome,
            Outcome::DifferentClient
        );
        assert!(checks.receipt(codex, "a", Entry::Ready).is_none());
        assert!(checks.observe("codex", seen(5, CURRENT), Some(id)));
        assert!(!checks.observe("codex", seen(6, CURRENT), Some(id)));
        assert_eq!(checks.observed["codex"].at_ms, 6);
        assert_eq!(checks.receipt(codex, "a", Entry::Ready).unwrap().at_ms, 5);
        assert_eq!(
            checks.receipt(codex, "a", Entry::Ready).unwrap().outcome,
            Outcome::Verified
        );
        assert!(checks.receipt(codex, "b", Entry::Ready).is_none());
        assert!(checks.receipt(codex, "a", Entry::Ready).is_none());
    }

    #[test]
    fn expired_unknown_and_version_mismatch_never_verify() {
        let mut checks = Checks::default();
        let target = Client::DshWeb;
        let id = start(&mut checks, target, "f");
        checks.challenges.get_mut(&target).unwrap().started -= LIFETIME;
        checks.observe("dsh", seen(1, CURRENT), Some(id));
        assert!(checks.receipt(target, "f", Entry::Ready).is_none());
        for (version, family, outcome) in [
            (OLD, "dsh", Outcome::DifferentVersion),
            (OLD, "codex", Outcome::DifferentClient),
            (OLD, "", Outcome::UnknownClient),
            (CURRENT, "", Outcome::UnknownClient),
            (CURRENT, "dsh", Outcome::Verified),
        ] {
            let id = start(&mut checks, target, "f");
            assert!(checks.observe(family, seen(2, version), Some(id)));
            assert!(!checks.observed.contains_key(""));
            assert!(
                checks
                    .receipt(Client::DshDesktop, "f", Entry::Ready)
                    .is_none()
            );
            assert_eq!(
                checks.receipt(target, "f", Entry::Ready).unwrap().outcome,
                outcome
            );
        }
    }

    #[test]
    fn ordinary_requests_supersede_conflicting_receipts_without_verifying() {
        let mut checks = Checks::default();
        let client = Client::Codex;
        let outcome =
            |checks: &mut Checks| checks.receipt(client, "a", Entry::Ready).map(|r| r.outcome);
        let id = start(&mut checks, client, "a");
        assert!(checks.observe("codex", seen(10, CURRENT), Some(id)));
        assert!(checks.observe("antigravity", seen(11, OLD), None));
        assert!(!checks.observe("", seen(12, OLD), None));
        assert_eq!(outcome(&mut checks), Some(Outcome::Verified));
        assert!(checks.observe("codex", seen(13, OLD), None));
        assert_eq!(outcome(&mut checks), None);
        assert!(checks.observe("codex", seen(14, CURRENT), None));
        assert_eq!(outcome(&mut checks), None);
        assert!(!checks.observe("codex", seen(15, CURRENT), Some(id)));
        assert_eq!(outcome(&mut checks), None);

        let id = start(&mut checks, client, "a");
        assert!(checks.observe("codex", seen(16, OLD), Some(id)));
        assert_eq!(outcome(&mut checks), Some(Outcome::DifferentVersion));
        assert!(checks.observe("codex", seen(17, CURRENT), None));
        assert_eq!(outcome(&mut checks), None);
        let id = start(&mut checks, client, "a");
        assert!(checks.observe("codex", seen(18, CURRENT), Some(id)));
        assert_eq!(outcome(&mut checks), Some(Outcome::Verified));

        // An unversioned caller cannot carry a previous success forward,
        // and a newer release also differs from the running desktop.
        let unknown = Observation {
            mcp_version: None,
            ..seen(19, CURRENT)
        };
        assert!(checks.observe("codex", unknown, None));
        assert_eq!(outcome(&mut checks), None);
        assert_eq!(
            serde_json::to_value(&checks.observed["codex"]).unwrap(),
            serde_json::json!({"atMs":19,"mcpVersion":null})
        );
        let id = start(&mut checks, client, "a");
        assert!(checks.observe("codex", seen(20, "99.0.0"), Some(id)));
        assert_eq!(outcome(&mut checks), Some(Outcome::DifferentVersion));
    }

    #[test]
    fn newer_observation_wins_over_delayed_status_and_expires_without_reviving_success() {
        let mut checks = Checks::default();
        let client = Client::Codex;
        let id = start(&mut checks, client, "a");
        let mut delayed = seen(101, CURRENT);
        delayed.received -= Duration::from_millis(20);
        checks.challenges.get_mut(&client).unwrap().started -= Duration::from_secs(1);
        // Wall clock may have moved backwards between the two requests.
        assert!(checks.observe("codex", seen(100, OLD), None));
        assert!(!checks.observe("codex", delayed, Some(id)));
        assert_eq!(checks.observed["codex"].mcp_version.as_deref(), Some(OLD));
        assert!(checks.receipt(client, "a", Entry::Ready).is_none());
        checks.observed.get_mut("codex").unwrap().received -= LIFETIME;
        assert!(checks.expire());
        assert!(!checks.expire());
        assert!(checks.observed.is_empty());
        assert!(checks.receipt(client, "a", Entry::Ready).is_none());
    }

    #[test]
    fn client_rows_share_dsh_activity_but_only_the_chosen_profile_has_a_receipt() {
        use super::super::{Registry, Target};
        use serde_json::json;
        let dir = tempfile::tempdir().unwrap();
        let registry = Registry::default();
        let mut rows = [Client::DshDesktop, Client::DshWeb, Client::Codex].map(|client| {
            let target = Target {
                client,
                installed: true,
                path: dir.path().join(format!("{client:?}")),
                ambiguous: false,
            };
            let exe = "C:/Studio/PixelPen.exe";
            std::fs::write(&target.path, target.updated("", exe).unwrap()).unwrap();
            let row = registry.info(&target, exe);
            assert_eq!(row.entry, Entry::Ready);
            row
        });
        let mut checks = Checks::default();
        let id = start(&mut checks, Client::DshWeb, &rows[1].revision);
        assert!(checks.observe("dsh", seen(10, CURRENT), Some(id)));
        checks.annotate(&mut rows);
        let result = serde_json::to_value(&rows).unwrap();
        assert_eq!(
            result[0]["lastSeen"],
            json!({"atMs":10, "mcpVersion":CURRENT})
        );
        assert_eq!(result[1]["lastSeen"], result[0]["lastSeen"]);
        assert_eq!(
            result[1]["receipt"],
            json!({"atMs":10, "outcome":"verified"})
        );
        assert!(result[0]["receipt"].is_null() && result[2]["lastSeen"].is_null());
        assert!(!result.to_string().contains(&id.to_string()));

        // Recent matching activity does not renew a manual receipt forever.
        let check = checks.challenges.get_mut(&Client::DshWeb).unwrap();
        check.receipt.as_mut().unwrap().received -= LIFETIME;
        checks.observe("dsh", seen(11, CURRENT), None);
        assert!(checks.expire());
        checks.annotate(&mut rows);
        assert!(rows[1].receipt.is_none() && rows[1].last_seen.is_some());
        checks.observe("dsh", seen(12, OLD), None);
        checks.clear(Client::DshWeb);
        checks.annotate(&mut rows);
        assert_eq!(
            rows[1].last_seen.as_ref().unwrap().mcp_version.as_deref(),
            Some(OLD)
        );
        checks.observed.get_mut("dsh").unwrap().received -= LIFETIME;
        checks.annotate(&mut rows);
        assert!(
            rows.iter()
                .all(|row| row.last_seen.is_none() && row.receipt.is_none())
        );
    }
}
