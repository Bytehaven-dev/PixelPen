//! Integration tests use the binary's private modules to prepare input files and
//! reference frames. Linking them once as a dev-dependency keeps their unit tests
//! registered only under the pixelpen binary's test harness.

#[allow(dead_code)]
#[path = "../project_io.rs"]
mod archive;
#[path = "../blend.rs"]
pub mod blend;
#[path = "../live_fx.rs"]
mod live_fx;
#[allow(dead_code)]
#[path = "../schema.rs"]
pub mod schema;

pub mod project_io {
    pub use crate::archive::{atomic_write, open_project, read_project};
    use crate::{archive, schema::Project};
    use std::path::Path;

    // The binary's write_project shortcut exists only under cfg(test).
    pub fn write_project(path: &Path, project: &Project) -> archive::FileResult<()> {
        archive::ProjectTarget::capture(path)?.write(project)
    }
}
