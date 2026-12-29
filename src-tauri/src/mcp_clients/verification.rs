//! Read-only checks are matched to one requested client, configuration and time window.
//! An ordinary status query never marks a client as verified.
use super::{Client, Entry};
use serde::Serialize;
use std::{
    collections::HashMap,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

const LIFETIME: Duration = Duration::from_secs(300);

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
}

struct Challenge {
    id: String,
    revision: String,
    started: Instant,
    receipt: Option<Receipt>,
}

#[derive(Default)]
pub(super) struct Checks(HashMap<Client, Challenge>);

impl Checks {
    pub fn start(&mut self, client: Client, revision: String) -> String {
        let id = Uuid::new_v4().to_string();
        self.0.insert(
            client,
            Challenge {
                id: id.clone(),
                revision,
                started: Instant::now(),
                receipt: None,
            },
        );
        id
    }

    pub fn clear(&mut self, client: Client) {
        self.0.remove(&client);
    }

    pub fn accept(&mut self, id: &str, version: &str, family: &str) -> bool {
        let Some((client, challenge)) = self.0.iter_mut().find(|(_, c)| c.id == id) else {
            return false;
        };
        if challenge.receipt.is_some() || challenge.started.elapsed() >= LIFETIME {
            return false;
        }
        let expected = match client {
            Client::Codex => "codex",
            Client::Antigravity => "antigravity",
            Client::DshDesktop | Client::DshWeb => "dsh",
        };
        let outcome = if version != env!("CARGO_PKG_VERSION") {
            Outcome::DifferentVersion
        } else if family.is_empty() {
            Outcome::UnknownClient
        } else if family != expected {
            Outcome::DifferentClient
        } else {
            Outcome::Verified
        };
        let at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        challenge.receipt = Some(Receipt { outcome, at_ms });
        true
    }

    pub fn receipt(&mut self, client: Client, revision: &str, entry: Entry) -> Option<Receipt> {
        let check = self.0.get(&client)?;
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

    #[test]
    fn checks_bind_client_revision_and_single_use() {
        let mut checks = Checks::default();
        let codex = Client::Codex;
        let old = checks.start(codex, "a".into());
        let id = checks.start(codex, "a".into());
        let other = checks.start(Client::Antigravity, "b".into());
        let v = env!("CARGO_PKG_VERSION");
        assert!(!checks.accept(&old, v, "codex"));
        assert!(!checks.accept("", v, "codex"));
        assert!(checks.accept(&other, v, "codex"));
        assert_eq!(
            checks
                .receipt(Client::Antigravity, "b", Entry::Ready)
                .unwrap()
                .outcome,
            Outcome::DifferentClient
        );
        assert!(checks.receipt(codex, "a", Entry::Ready).is_none());
        assert!(checks.accept(&id, v, "codex"));
        assert!(!checks.accept(&id, v, "codex"));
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
        let v = env!("CARGO_PKG_VERSION");
        let id = checks.start(target, "f".into());
        checks.0.get_mut(&target).unwrap().started -= LIFETIME;
        assert!(!checks.accept(&id, v, "dsh"));
        for (version, family, outcome) in [
            ("0.1.0", "dsh", Outcome::DifferentVersion),
            (v, "", Outcome::UnknownClient),
            (v, "dsh", Outcome::Verified),
        ] {
            let id = checks.start(target, "f".into());
            assert!(checks.accept(&id, version, family));
            assert!(checks.receipt(Client::DshDesktop, "f", Entry::Ready).is_none());
            assert_eq!(
                checks.receipt(target, "f", Entry::Ready).unwrap().outcome,
                outcome
            );
        }
    }
}
