// Use the same bound parameters and JSON decoding without exporting raw SQL from backend.
use backend::error::AppError;

#[path = "../../src/apps/rows.rs"]
#[allow(dead_code)] // Some integration binaries only query lists.
mod rows;
pub(crate) use rows::*;
