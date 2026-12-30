//! Creation addresses a workspace, never an implicit drawing target.
use super::{FileResult, LiveSessionSnapshot};
use crate::agent_ops::MAX_DEFAULT_FPS;
use crate::schema::{MAX_FRAMES, MAX_SIDE};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Intent {
    FirstDrawing,
    NewProject,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Sprite,
    Animation,
    Material3d,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct CreateArgs {
    intent: Intent,
    #[serde(default)]
    expected_tab_ids: Vec<String>,
    kind: Kind,
    name: Option<String>,
    width: u32,
    height: u32,
    frames: Option<usize>,
    fps: Option<u32>,
    tile_size: Option<u32>,
}

impl CreateArgs {
    pub(super) fn validate(mut self) -> FileResult<Self> {
        if self.intent == Intent::FirstDrawing && !self.expected_tab_ids.is_empty() {
            return Err("INVALID_ARGS: firstDrawing requires an empty workspace.".into());
        }
        let mut ids = HashSet::new();
        if self.expected_tab_ids.iter().any(|id|
            id.trim().is_empty() || id.len() > 256 || !ids.insert(id)
        ) {
            return Err("INVALID_ARGS: Pass the distinct session.tabs[].id values from live_status.".into());
        }
        if let Some(name) = &mut self.name {
            *name = name.trim().to_owned();
            if name.is_empty() || name.chars().count() > 128 || name.chars().any(char::is_control) {
                return Err("INVALID_ARGS: Use a project name of 1 to 128 printable characters.".into());
            }
        }
        if !(1..=MAX_SIDE).contains(&self.width) || !(1..=MAX_SIDE).contains(&self.height) {
            return Err(format!("INVALID_ARGS: width and height must be in 1..{MAX_SIDE}.").into());
        }
        if self.kind == Kind::Animation {
            if !self.frames.is_some_and(|n| (1..=MAX_FRAMES).contains(&n)) {
                return Err(format!("INVALID_ARGS: An animation requires frames in 1..{MAX_FRAMES}.").into());
            }
        } else if self.frames.is_some() {
            return Err("INVALID_ARGS: Only animations accept frames.".into());
        }
        if self.fps.is_some_and(|fps| self.kind == Kind::Material3d || !(1..=MAX_DEFAULT_FPS).contains(&fps)) {
            return Err(format!("INVALID_ARGS: fps must be in 1..{MAX_DEFAULT_FPS} for 2D projects only.").into());
        }
        if let Some(tile) = self.tile_size
            && (self.kind != Kind::Material3d
                || (tile > 0 && (!self.width.is_multiple_of(tile) || !self.height.is_multiple_of(tile))))
        {
            return Err("INVALID_ARGS: tileSize is only for 3D materials. Use 0 or a divisor of both dimensions.".into());
        }
        Ok(self)
    }

    // The editor checks again against its authoritative tabs after approval.
    pub(super) fn matches(&self, session: &LiveSessionSnapshot) -> bool {
        if self.intent == Intent::FirstDrawing && (session.active_tab_id.is_some() || session.agent_tab_id.is_some()) {
            return false;
        }
        self.expected_tab_ids.len() == session.tabs.len()
            && session.tabs.iter().all(|tab| self.expected_tab_ids.contains(&tab.id))
    }
}
