use super::*;
use std::collections::VecDeque;

#[derive(Default)]
struct Fake {
  calls: Vec<(String, Value)>,
  replies: VecDeque<Result<(u64, Vec<u8>), String>>,
}

impl Fake {
  fn json(&mut self, value: Value) {
    self.reply(200, value.to_string().as_bytes());
  }

  fn reply(&mut self, status: u64, data: &[u8]) {
    self.replies.push_back(Ok((status, data.to_vec())));
  }

  fn missing(&mut self) {
    self.reply(404, br#"{"ok":false,"error":{"code":"not_found"}}"#);
  }

  fn dir(&mut self) {
    self.json(json!({"ok":true,"result":{"kind":"dir"}}));
  }

  fn ok(&mut self) {
    self.json(json!({"ok":true}));
  }
}

impl Daemon for Fake {
  async fn request(&mut self, route: &str, body: Option<Value>) -> Result<(u64, Vec<u8>), String> {
    assert_eq!(route.starts_with("/fs/raw/"), body.is_none());
    self.calls.push((route.to_owned(), body.unwrap_or_default()));
    self.replies.pop_front().expect("unexpected request")
  }
}

#[test]
fn validate_before_connecting() {
  for path in HOME {
    assert!(Change::new(path, Some(b"")).is_ok());
    assert!(Change::new(path, None).is_err());
  }
  for path in [
    "config/home.yaml",
    "config/skills.yaml",
    "config/x",
    "identity.md",
    "memory",
    "memory/",
    "memory/..",
    "memory/../USER.md",
    "memory//x",
    "memory/./x",
    "memory/C:/x",
    "memory/aux.txt",
    "memory/a\\b",
    "memory/a\0b",
    "memory/.muse4ai-keep",
    "/memory/x",
    "workspace/custom-skills",
    "workspace/other/a",
    "workspace/custom-skills2/a",
  ] {
    assert!(Change::new(path, Some(b"x")).is_err(), "{path}");
    assert!(Change::new(path, None).is_err(), "{path}");
  }
  assert!(Change::new("memory/a", Some(&vec![0; MAX_FILE + 1])).is_err());
  assert!(Change::new(&format!("memory/{}", "a".repeat(506)), None).is_err());
}

fn tree(fs: &mut Fake) {
  fs.json(json!({"entries":[
    {"name":"USER.md","type":"file","size":0}, {"name":"unrelated","type":"dir"},
    {"name":"memory","type":"directory"}, {"name":"workspace","type":"dir"}, {"name":"config","type":"folder"}
  ]}));
  fs.json(json!({"entries":[{"name":"home.yaml","kind":"file","size":1},{"name":"ignored","type":"file"}]}));
  fs.json(json!({"result":{"entries":[{"name":"图 +#.bin","kind":"file","size":2}]}}));
  fs.json(json!({"entries":[{"name":"sub","kind":"dir"}]}));
  fs.json(json!({"entries":[{"name":"a","kind":"file","size":1}]}));
}

#[tokio::test]
async fn raw_bytes_only_and_no_workspace_enumeration() {
  let mut fs = Fake::default();
  tree(&mut fs);
  for data in [&b""[..], b"c", b"m", &[0, 255]] {
    fs.reply(200, data);
  }
  tree(&mut fs);
  let files = read_profile(&mut fs).await.unwrap();
  assert_eq!(files.len(), 4);
  assert!(files["USER.md"].is_empty());
  assert_eq!(files["config/home.yaml"], b"c");
  assert_eq!(files["memory/sub/a"], b"m");
  assert_eq!(files["workspace/custom-skills/图 +#.bin"], [0, 255]);
  assert_eq!(
    fs.calls[8].0,
    "/fs/raw/workspace/custom-skills/%E5%9B%BE%20%2B%23.bin"
  );
  assert!(fs.calls.iter().all(|(route, b)| route != "/fs/list"
    || matches!(
      b["path"].as_str(),
      Some("." | "config" | "workspace/custom-skills" | "memory" | "memory/sub")
    )));
}

#[tokio::test]
async fn bad_or_partial_listings_are_never_empty_profiles() {
  for bad in [
    json!({}),
    json!({"ok":false,"entries":[]}),
    json!({"success":false,"entries":[]}),
    json!({"path":"memory","entries":[]}),
    json!({"error":"failure","entries":[]}),
    json!({"entries":[],"hasMore":true}),
    json!({"entries":[],"total":1}),
    json!({"entries":[null]}),
    json!({"entries":[{"name":"USER.md","type":"file"}]}),
    json!({"entries":[{"name":"memory","type":"link"}]}),
    json!({"entries":[{"name":"USER.md","type":"file","size":MAX_FILE+1}]}),
    json!({"entries":[{"name":"USER.md","type":"file","size":1},{"name":"USER.md","type":"file","size":1}]}),
  ] {
    let mut fs = Fake::default();
    fs.json(bad);
    assert!(read_profile(&mut fs).await.is_err());
  }
  let mut fs = Fake::default();
  fs.missing();
  assert!(read_profile(&mut fs).await.is_err());
  fs.json(json!({"entries":[{"name":"memory","kind":"dir"}]}));
  fs.missing();
  assert!(read_profile(&mut fs).await.is_err());
  fs.json(json!({"entries":[{"name":"memory","kind":"dir"}]}));
  fs.json(json!({"entries":[{"name":"../x","type":"file","size":1}]}));
  assert!(read_profile(&mut fs).await.is_err());
}

#[tokio::test]
async fn optional_skills_requires_confirmed_absence() {
  let mut fs = Fake::default();
  let home = json!({"entries":[{"name":"workspace","kind":"dir"}]});
  fs.json(home.clone());
  fs.reply(404, br#"{"ok":false,"error":{"code":"unknown_route"}}"#);
  assert!(read_profile(&mut fs).await.is_err());
  for _ in 0..2 {
    fs.json(home.clone());
    fs.missing();
  }
  assert!(read_profile(&mut fs).await.unwrap().is_empty());
}

#[tokio::test]
async fn interrupted_changed_or_short_reads_discard_everything() {
  for result in [
    Err("offline".into()),
    Ok((200, vec![])),
    Ok((404, vec![1])),
    Ok((503, vec![1])),
  ] {
    let mut fs = Fake::default();
    tree(&mut fs);
    fs.reply(200, b"");
    fs.replies.push_back(result);
    assert!(read_profile(&mut fs).await.is_err());
  }
  let mut fs = Fake::default();
  fs.json(json!({"entries":[{"name":"USER.md","type":"file","size":1,"mtime":1}]}));
  fs.reply(200, b"a");
  fs.json(json!({"entries":[{"name":"USER.md","type":"file","size":1,"mtime":2}]}));
  assert!(read_profile(&mut fs).await.is_err());
}

#[tokio::test]
async fn never_delete_a_directory_and_never_recurse() {
  let mut fs = Fake::default();
  fs.dir();
  fs.dir();
  assert!(apply(&mut fs, Change::new("memory/a", None).unwrap())
    .await
    .is_err());
  assert!(fs.calls.iter().all(|(route, _)| route == "/fs/stat"));
  fs.dir();
  fs.json(json!({"kind":"file"}));
  fs.ok();
  apply(&mut fs, Change::new("memory/a", None).unwrap())
    .await
    .unwrap();
  assert_eq!(
    fs.calls[4],
    ("/fs/delete".into(), json!({"path":"memory/a","recursive":false}))
  );
}

#[tokio::test]
async fn inconsistent_stat_and_unrecognized_mutation_replies_fail_closed() {
  for bad in [
    json!({"kind":"dir","type":"file"}),
    json!({"kind":"file","path":"memory/other"}),
    json!({"kind":"link"}),
  ] {
    let mut fs = Fake::default();
    fs.dir();
    fs.json(bad);
    assert!(apply(&mut fs, Change::new("memory/a", None).unwrap())
      .await
      .is_err());
    assert!(fs.calls.iter().all(|(route, _)| route == "/fs/stat"));
  }
  for bad in [
    json!({}),
    json!({"ok":false}),
    json!({"ok":true,"result":{"error":"failed"}}),
  ] {
    let mut fs = Fake::default();
    fs.missing();
    fs.json(bad);
    assert!(apply(&mut fs, Change::new("USER.md", Some(b"x")).unwrap())
      .await
      .is_err());
  }
}

#[tokio::test]
async fn cannot_create_outside_skills_or_delete_an_unrelated_marker() {
  let mut fs = Fake::default();
  fs.missing();
  let change = Change::new("workspace/custom-skills/tool/x", Some(b"x")).unwrap();
  assert!(apply(&mut fs, change).await.is_err());
  assert_eq!(fs.calls.len(), 1);
  fs.json(json!({"kind":"file","size":8}));
  fs.reply(200, b"not-ours");
  assert!(remove(&mut fs, "memory/.muse4ai-keep", true).await.is_err());
  assert!(fs
    .calls
    .iter()
    .all(|(route, _)| route != "/fs/delete" && route != "/fs/write"));
}

#[tokio::test]
async fn create_one_level_at_a_time_and_clean_up_only_the_marker() {
  let mut fs = Fake::default();
  fs.missing();
  fs.ok();
  fs.missing();
  fs.ok();
  fs.json(json!({"kind":"file","size":8}));
  fs.reply(200, MARKER);
  fs.ok();
  apply(&mut fs, Change::new("memory/sub/empty", Some(b"")).unwrap())
    .await
    .unwrap();
  assert_eq!(fs.calls[1].1["path"], "memory/.muse4ai-keep");
  assert_eq!(
    fs.calls[3],
    (
      "/fs/write".into(),
      json!({"path":"memory/sub/empty","data_base64":"","overwrite":true,"append":false,"create_parent":true})
    )
  );
  assert_eq!(
    fs.calls[6],
    (
      "/fs/delete".into(),
      json!({"path":"memory/.muse4ai-keep","recursive":false})
    )
  );
}

#[tokio::test]
async fn chunked_binary_write_stops_on_uncertain_append() {
  let mut fs = Fake::default();
  fs.dir();
  fs.dir();
  fs.missing();
  fs.ok();
  fs.replies.push_back(Err("offline".into()));
  let bytes = vec![255; MUSE_FS_CHUNK_BYTES + 1];
  let change = Change::new("workspace/custom-skills/x", Some(&bytes)).unwrap();
  assert!(apply(&mut fs, change).await.is_err());
  let first = &fs.calls[3].1;
  assert_eq!(first["overwrite"], true);
  assert_eq!(
    STANDARD.decode(first["data_base64"].as_str().unwrap()).unwrap(),
    bytes[..MUSE_FS_CHUNK_BYTES]
  );
  assert_eq!(
    fs.calls[4].1,
    json!({"path":"workspace/custom-skills/x","data_base64":"/w==","overwrite":false,"append":true,"create_parent":false})
  );
}
