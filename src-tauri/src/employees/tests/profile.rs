use super::*;

const ASSET: &str = "workspace/custom-skills/画图/icon.bin";
const REMOTE: &str = "employee_commit_remote";

// Offline fixture from Muse4AI d3ff10e buildManifest + manifestJson + makeZip.
// Includes a BOM, CRLF, a non-ASCII skill path, non-UTF-8 bytes and backup-only config.
const UPSTREAM: &str = concat!(
  "UEsDBBQAAAgAAAAAIVpydX4kbQIAAG0CAAANAAAAZW1wbG95ZWUuanNvbnsKICAiZm9ybWF0IjogMSwKICAiYXBw",
  "IjogIm11c2U0YWkiLAogICJuYW1lIjogIlNhbXBsZSIsCiAgImhhbmRsZSI6ICJzYW1wbGUiLAogICJkZXNjcmlw",
  "dGlvbiI6ICIiLAogICJleHBvcnRlZEF0IjogIjE5NzAtMDEtMDFUMDA6MDA6MDAuMDAwWiIsCiAgImZpbGVzIjog",
  "WwogICAgewogICAgICAicGF0aCI6ICJJREVOVElUWS5tZCIsCiAgICAgICJzaGEyNTYiOiAiYTlmN2FkNzU5NTFj",
  "MGJiMjQyNjA3MmY4ZmI0ZTI4NjE3M2RlMDBkZjlmNGNjMTAxMTVlNjRlYmI0NjEzNjM3NCIsCiAgICAgICJzaXpl",
  "IjogNwogICAgfSwKICAgIHsKICAgICAgInBhdGgiOiAid29ya3NwYWNlL2N1c3RvbS1za2lsbHMv55S75Zu+L2lj",
  "b24uYmluIiwKICAgICAgInNoYTI1NiI6ICJlZGM4MWY3ZTRlZTM1OGZiOTFlOTRiZDliZDc0MDc5YzNkY2JhMzZm",
  "NDBmMmM4YTM2ZTdhZTA1NjdhZmVjYzhmIiwKICAgICAgInNpemUiOiA0CiAgICB9LAogICAgewogICAgICAicGF0",
  "aCI6ICJjb25maWcvaG9tZS55YW1sIiwKICAgICAgInNoYTI1NiI6ICJjMjNjODAyOWUzYzFlZTdhNzk5N2FiOTY2",
  "YWZjY2IxMDU5Yzg5MDVmMmRhYzI0ZmFlZDU1ZDg3MzM4NTQ0MjhlIiwKICAgICAgInNpemUiOiA4CiAgICB9CiAg",
  "XQp9ClBLAwQUAAAIAAAAACFa3WLDxgcAAAAHAAAAEQAAAGZpbGVzL0lERU5USVRZLm1k77u/SGkNClBLAwQUAAAI",
  "AAAAACFakFl/awQAAAAEAAAALQAAAGZpbGVzL3dvcmtzcGFjZS9jdXN0b20tc2tpbGxzL+eUu+Wbvi9pY29uLmJp",
  "bgD/AYBQSwMEFAAACAAAAAAhWpjC+A8IAAAACAAAABYAAABmaWxlcy9jb25maWcvaG9tZS55YW1sb246IHRydWVQ",
  "SwECFAAUAAAIAAAAACFacnV+JG0CAABtAgAADQAAAAAAAAAAAAAAAAAAAAAAZW1wbG95ZWUuanNvblBLAQIUABQA",
  "AAgAAAAAIVrdYsPGBwAAAAcAAAARAAAAAAAAAAAAAAAAAJgCAABmaWxlcy9JREVOVElUWS5tZFBLAQIUABQAAAgA",
  "AAAAIVqQWX9rBAAAAAQAAAAtAAAAAAAAAAAAAAAAAM4CAABmaWxlcy93b3Jrc3BhY2UvY3VzdG9tLXNraWxscy/n",
  "lLvlm74vaWNvbi5iaW5QSwECFAAUAAAIAAAAACFamML4DwgAAAAIAAAAFgAAAAAAAAAAAAAAAAAdAwAAZmlsZXMv",
  "Y29uZmlnL2hvbWUueWFtbFBLBQYAAAAABAAEABkBAABZAwAAAAA=",
);

#[test]
fn upstream_archive_round_trip_preserves_selected_bytes_and_hashes() {
  let dir = tempdir().unwrap();
  let root = dir.path();
  let e = call(root, "employee_import", json!({"data":UPSTREAM}));
  let id = &e["id"];
  assert_eq!(
    e["files"],
    json!({"IDENTITY.md":"\u{feff}Hi\r\n","config/home.yaml":"on: true"})
  );
  assert_eq!(e["binaryFiles"], json!({(ASSET):"AP8BgA=="}));
  call(
    root,
    "employee_update",
    json!({"id":id,"revision":1,"binaryFiles":{(ASSET):"AA=="}}),
  );
  let sid = &history(root, id)[0]["snapshotId"];
  let export = call(root, "employee_export", json!({"id":id,"snapshotId":sid}));
  let mut original = ZipArchive::new(Cursor::new(STANDARD.decode(UPSTREAM).unwrap())).unwrap();
  let bytes = STANDARD.decode(export["data"].as_str().unwrap()).unwrap();
  let mut saved = ZipArchive::new(Cursor::new(bytes)).unwrap();
  let manifest: Manifest =
    serde_json::from_reader(saved.by_name("employee.json").unwrap()).unwrap();
  assert_eq!(manifest.files.len(), 3);
  for file in manifest.files {
    let entry = format!("files/{}", file.path);
    let mut expected = Vec::new();
    let mut actual = Vec::new();
    original
      .by_name(&entry)
      .unwrap()
      .read_to_end(&mut expected)
      .unwrap();
    saved
      .by_name(&entry)
      .unwrap()
      .read_to_end(&mut actual)
      .unwrap();
    assert_eq!(actual, expected);
    assert_eq!(file.size, expected.len());
    assert_eq!(file.sha256, digest(expected));
  }
  let restored = call(
    root,
    "employee_restore",
    json!({"id":id,"revision":2,"snapshotId":sid}),
  );
  assert_eq!(restored["binaryFiles"], e["binaryFiles"]);
}

#[test]
fn old_profiles_and_snapshots_default_local_preferences_and_do_not_export_them() {
  let dir = tempdir().unwrap();
  let root = dir.path();
  let e = create(root);
  let id = &e["id"];
  let mut legacy = e.clone();
  for key in ["binaryFiles", "swapMode", "syncEnabled", "autoTargets"] {
    legacy.as_object_mut().unwrap().remove(key);
  }
  connect(root)
    .unwrap()
    .execute("UPDATE employees SET profile=?1", [legacy.to_string()])
    .unwrap();
  assert_eq!(call(root, "employee_list", json!({}))[0], e);
  let updated = call(
    root,
    "employee_update",
    json!({"id":id,"revision":1,"swapMode":"clean",
    "syncEnabled":true,"autoSwap":true,"autoTargets":[" b ","a","b"],"binaryFiles":{(ASSET):"QQ=="}}),
  );
  assert_eq!(updated["autoTargets"], json!(["b", "a"]));
  assert_eq!(updated["syncEnabled"], true);
  assert_eq!(updated["swapMode"], "clean");
  assert_eq!(call(root, "employee_list", json!({}))[0], updated);
  assert_eq!(history(root, id)[0]["employee"], e);
  let archive = call(root, "employee_export", json!({"id":id}));
  let data = STANDARD.decode(archive["data"].as_str().unwrap()).unwrap();
  let mut zip = ZipArchive::new(Cursor::new(data)).unwrap();
  let m: Value = serde_json::from_reader(zip.by_name("employee.json").unwrap()).unwrap();
  for field in [
    "syncEnabled",
    "autoTargets",
    "swapMode",
    "autoSwap",
    "accountId",
  ] {
    assert!(m.get(field).is_none());
  }
  let copy = call(root, "employee_import", archive);
  assert_eq!(copy["swapMode"], "merge");
  assert_eq!(copy["syncEnabled"], false);
  assert_eq!(copy["autoTargets"], json!([]));
  assert_eq!(copy["binaryFiles"], updated["binaryFiles"]);
}

#[test]
fn partial_edits_and_swap_respect_map_ownership_and_default_mode() {
  let dir = tempdir().unwrap();
  let root = dir.path();
  let alt = "workspace/custom-skills/alt";
  let e = call(
    root,
    "employee_create",
    json!({"name":"A","handle":"staff","accountId":"a",
    "binaryFiles":{(ASSET):"AA==",(alt):"/w=="},"swapMode":"clean","syncEnabled":true,"autoTargets":["b"]}),
  );
  assert_eq!(e["syncEnabled"], false);
  assert_eq!(e["autoTargets"], json!([]));
  let id = &e["id"];
  let detached = call(
    root,
    "employee_swap",
    json!({"id":id,"revision":1,"accountId":null}),
  );
  assert_eq!(detached["swapMode"], "clean");
  let edit = call(
    root,
    "employee_update",
    json!({"id":id,"revision":2,"files":{"USER.md":"new"}}),
  );
  assert_eq!(edit["binaryFiles"], e["binaryFiles"]);
  let cleared = call(
    root,
    "employee_update",
    json!({"id":id,"revision":3,"binaryFiles":{}}),
  );
  assert_eq!(cleared["files"], edit["files"]);
  call(
    root,
    "employee_update",
    json!({"id":id,"revision":4,"files":{(alt):"text"}}),
  );
  let merged = call(
    root,
    "employee_swap",
    json!({"id":id,"revision":5,"accountId":"a","mode":"merge"}),
  );
  assert_eq!(merged["swapMode"], "clean");
  assert_eq!(merged["binaryFiles"], json!({(ASSET):"AA=="}));
  assert_eq!(merged["files"][alt], "text");
  call(root, "employee_undo", json!({"id":id,"revision":6}));
  let clean = call(
    root,
    "employee_swap",
    json!({"id":id,"revision":7,"accountId":"a"}),
  );
  assert_eq!(clean["binaryFiles"], json!({}));
}

#[test]
fn remote_commit_replaces_both_maps_checks_bindings_and_can_detach() {
  let dir = tempdir().unwrap();
  let root = dir.path();
  let e = create(root);
  let id = &e["id"];
  let mut input = json!({"id":id,"revision":1,"accountId":"local-b",
    "files":{"config/skills.yaml":"new"},"binaryFiles":{(ASSET):"AA=="},"name":"ignored","syncEnabled":true});
  assert!(handle(root, REMOTE, input.clone()).is_err());
  let checks = std::cell::RefCell::new(Vec::new());
  let after = checked(root, REMOTE, input.clone(), |account, target| {
    checks.borrow_mut().push((account.to_owned(), target));
    Ok(())
  })
  .unwrap();
  assert_eq!(
    checks.into_inner(),
    [
      (String::from("local-a"), false),
      (String::from("local-b"), true)
    ]
  );
  assert_eq!(after["revision"], 2);
  assert_eq!(after["name"], e["name"]);
  assert_eq!(after["syncEnabled"], false);
  for key in ["accountId", "files", "binaryFiles"] {
    assert_eq!(after[key], input[key]);
  }
  let commit = |args| checked(root, REMOTE, args, |_, _| Ok(())).unwrap();
  input["revision"] = json!(2);
  assert_eq!(commit(input.clone()), after);
  assert_eq!(history(root, id).as_array().unwrap().len(), 1);
  assert_eq!(history(root, id)[0]["employee"], e);
  input["accountId"] = Value::Null;
  input["files"] = e["files"].clone();
  input["binaryFiles"] = json!({});
  let undone = commit(input);
  assert!(undone["accountId"].is_null());
  assert_eq!(undone["files"], e["files"]);
  assert_eq!(undone["binaryFiles"], json!({}));
  assert_eq!(history(root, id)[0]["employee"], after);
}

#[test]
fn partial_invalid_and_conflicting_remote_commits_roll_back() {
  let dir = tempdir().unwrap();
  let root = dir.path();
  let e = create(root);
  let id = &e["id"];
  let other = call(
    root,
    "employee_create",
    json!({"name":"Other","handle":"other","accountId":"taken"}),
  );
  let input = json!({"id":id,"revision":1,"accountId":"free","files":{},"binaryFiles":{}});
  for missing in ["files", "binaryFiles", "accountId"] {
    let mut partial = input.clone();
    partial.as_object_mut().unwrap().remove(missing);
    assert!(checked(root, REMOTE, partial, |_, _| Ok(())).is_err());
  }
  for (key, value) in [
    ("revision", json!(0)),
    ("accountId", json!("taken")),
    ("files", json!({"config/not-allowed.yaml":"x"})),
    ("binaryFiles", json!({(ASSET):"!"})),
  ] {
    let mut bad = input.clone();
    bad[key] = value;
    assert!(checked(root, REMOTE, bad, |_, _| Ok(())).is_err());
  }
  for deny in [true, false] {
    assert!(checked(root, REMOTE, input.clone(), |_, target| {
      if target == deny {
        Err("busy".into())
      } else {
        Ok(())
      }
    })
    .is_err());
  }
  assert_eq!(history(root, id), json!([]));
  assert_eq!(call(root, "employee_list", json!({})), json!([other, e]));
}

#[test]
fn invalid_edits_and_bad_binary_archives_leave_no_snapshot_or_copy() {
  let dir = tempdir().unwrap();
  let root = dir.path();
  let e = create(root);
  for mut patch in [
    json!({"binaryFiles":{(ASSET):"!"}}),
    json!({"binaryFiles":{"config/home.yaml":"AA=="}}),
    json!({"binaryFiles":{"memory/icon":"QQ=="}}),
    json!({"files":{(ASSET):"a"},"binaryFiles":{(ASSET):"AA=="}}),
    json!({"files":{(ASSET):"\0"}}),
    json!({"syncEnabled":1}),
    json!({"swapMode":"unknown"}),
    json!({"autoTargets":[" "]}),
    json!({"autoTargets":[42]}),
    json!({"autoTargets":null}),
  ] {
    patch["id"] = e["id"].clone();
    patch["revision"] = json!(1);
    assert!(handle(root, "employee_update", patch).is_err());
  }
  for (path, hash) in [(ASSET, digest([1u8])), ("memory/icon", digest([0u8]))] {
    let m = json!({"name":"bad","format":1,"files":[{"path":path,"size":1,"sha256":hash}]});
    let zip = package(m, &format!("files/{path}"), &[0]);
    assert!(handle(
      root,
      "employee_import",
      json!({"data":STANDARD.encode(zip)})
    )
    .is_err());
  }
  assert_eq!(history(root, &e["id"]), json!([]));
  assert_eq!(call(root, "employee_list", json!({})), json!([e]));
}

#[test]
fn preflight_and_storage_limits_use_decoded_skill_bytes() {
  for bad in [
    "USER.md",
    "memory/image",
    "config/home.yaml",
    "workspace/custom-skills/../x",
  ] {
    assert!(check_profile(&BTreeMap::from([(bad.into(), vec![0xff])])).is_err());
  }
  let bytes = vec![0; MAX_FILE];
  let mut e = Employee::default();
  e.binary_files.insert(ASSET.into(), STANDARD.encode(&bytes));
  assert_eq!(profile_bytes(&e).unwrap()[ASSET].len(), MAX_FILE);
  assert!(check_profile(&BTreeMap::from([(ASSET.into(), bytes)])).is_ok());
  e.files = (0..MAX_FILES)
    .map(|i| (format!("memory/{i}"), String::new()))
    .collect();
  assert!(profile_bytes(&e).is_err());
  let mut total = MAX_TOTAL - 1;
  check_file(ASSET, 1, true, &mut total).unwrap();
  assert!(check_file("USER.md", 1, false, &mut total).is_err());
}
