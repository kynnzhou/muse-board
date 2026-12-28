use serde_json::{json, Value};
use std::{
  fs::{self, File},
  io::{self, Cursor, Write},
  path::{Component, Path},
};
use zip::{write::SimpleFileOptions, ZipWriter};

// Only ship the reviewed resource. Never collect files from the workspace or a previous install.
const SKILL: &str = include_str!("../skills/muse-board/SKILL.md");

fn archive() -> zip::result::ZipResult<Vec<u8>> {
  let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
  zip.start_file("muse-board/SKILL.md", SimpleFileOptions::default())?;
  zip.write_all(SKILL.as_bytes())?;
  Ok(zip.finish()?.into_inner())
}

fn write_new(path: &Path, bytes: &[u8]) -> io::Result<()> {
  let mut file = File::create_new(path)?;
  if let Err(err) = file.write_all(bytes).and_then(|_| file.sync_all()) {
    drop(file);
    let _ = fs::remove_file(path);
    return Err(err);
  }
  Ok(())
}

fn install(target: &Path) -> io::Result<()> {
  // Reserve the whole folder, including when an existing skill contains other files only.
  fs::create_dir(target)?;
  if let Err(err) = write_new(&target.join("SKILL.md"), SKILL.as_bytes()) {
    let _ = fs::remove_dir(target);
    return Err(err);
  }
  Ok(())
}

pub fn handle(_root: &Path, action: &str, args: Value) -> Result<Value, String> {
  let directory = args["directory"]
    .as_str()
    .map(Path::new)
    .filter(|p| p.is_absolute() && !p.components().any(|c| c == Component::ParentDir) && p.is_dir())
    .ok_or("skill_invalid_directory")?;
  let (path, result) = match action {
    "skill_install" => {
      let path = directory.join("muse-board");
      let result = install(&path);
      (path, result)
    }
    "skill_export_zip" => {
      let path = directory.join("muse-board.zip");
      let result = write_new(&path, &archive().map_err(|_| "skill_write_failed")?);
      (path, result)
    }
    _ => return Err("skill_unknown_action".into()),
  };
  result.map_err(|err| {
    if err.kind() == io::ErrorKind::AlreadyExists || path.symlink_metadata().is_ok() {
      "skill_exists"
    } else {
      "skill_write_failed"
    }
  })?;
  Ok(json!({"path": path}))
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::io::Read;
  use tempfile::tempdir;

  #[test]
  fn install_and_zip_contain_only_the_builtin_bilingual_skill() {
    let root = tempdir().unwrap();
    let directory = root.path().join("技能 folder");
    fs::create_dir(&directory).unwrap();
    let args = json!({"directory": directory, "key": "fixture-only", "files": ["unexpected"]});
    let installed = handle(root.path(), "skill_install", args.clone()).unwrap();
    let folder = directory.join("muse-board");
    assert_eq!(installed["path"], json!(folder));
    assert_eq!(fs::read_dir(&folder).unwrap().count(), 1);
    assert_eq!(fs::read_to_string(folder.join("SKILL.md")).unwrap(), SKILL);
    fs::write(folder.join("local.txt"), "private fixture").unwrap();
    let exported = handle(root.path(), "skill_export_zip", args).unwrap();
    let path = directory.join("muse-board.zip");
    assert_eq!(exported["path"], json!(path));
    let mut zip = zip::ZipArchive::new(File::open(path).unwrap()).unwrap();
    assert_eq!(zip.len(), 1);
    let mut text = String::new();
    zip
      .by_name("muse-board/SKILL.md")
      .unwrap()
      .read_to_string(&mut text)
      .unwrap();
    assert_eq!(text, SKILL);
    assert!(text.contains("中文") && text.contains("English") && !text.contains("fixture-only"));
  }

  #[test]
  fn existing_folder_and_zip_are_untouched() {
    let root = tempdir().unwrap();
    let dir = root.path();
    fs::create_dir(dir.join("muse-board")).unwrap();
    fs::write(dir.join("muse-board.zip"), "original").unwrap();
    for action in ["skill_install", "skill_export_zip"] {
      assert_eq!(
        handle(dir, action, json!({"directory":dir})).unwrap_err(),
        "skill_exists"
      );
    }
    assert_eq!(fs::read_dir(dir.join("muse-board")).unwrap().count(), 0);
    assert_eq!(fs::read(dir.join("muse-board.zip")).unwrap(), b"original");
  }

  #[test]
  fn invalid_input_never_falls_back_to_workspace() {
    let root = tempdir().unwrap();
    let dir = root.path();
    for value in [
      Value::Null,
      json!("."),
      json!(dir.join("missing")),
      json!(dir.join("..")),
    ] {
      assert_eq!(
        handle(dir, "skill_install", json!({"directory":value})).unwrap_err(),
        "skill_invalid_directory"
      );
    }
    assert_eq!(
      handle(dir, "skill_other", json!({"directory":dir})).unwrap_err(),
      "skill_unknown_action"
    );
    assert_eq!(fs::read_dir(dir).unwrap().count(), 0);
  }
}
