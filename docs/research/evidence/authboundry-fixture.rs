// Appended to authboundry crates/server/tests/agent_credentials.rs at rkendel1/authboundry@f99c66b (not committed there).
// Needs authboundry's npm dependencies installed (npm ci): the production runtime's FeltDB bridge requires @feltdb/core.
// Run log of boundry-ci test/authz-real.test.ts against it: authz-real-2026-12-27.txt

/// Fixture for boundry-ci's AUTHZ-1 verification (boundry-ci test/authz-real.test.ts). Not part of this suite:
/// run with `BCI_FIXTURE_OUT=<file> cargo test -p <server crate> --test agent_credentials boundry_ci_fixture -- --ignored`.
/// Provisions a real authority (production runtime, local persistence) with a `boundry-ci` application whose
/// contract declares the ci.* capabilities, two agents with grants and real credentials, serves it over TCP, writes
/// what the client needs to BCI_FIXTURE_OUT, and keeps serving until `<BCI_FIXTURE_OUT>.stop` exists.
#[test]
#[ignore]
fn boundry_ci_fixture() {
    let out = std::path::PathBuf::from(std::env::var("BCI_FIXTURE_OUT").expect("BCI_FIXTURE_OUT"));
    let dir = scratch("boundry-ci-fixture");
    let fx = Fx::production(&dir, None);
    let caps = ["ci.run.read", "ci.artifact.read", "ci.execution.submit", "ci.run.cancel", "ci.job.approve", "ci.run.dispatch"];
    let (s, b, _) = fx.owner(Method::Post, "/_authboundry/control-plane/applications",
        json!({"id": "boundry-ci", "project_id": "fx-project", "name": "boundry-ci", "production_url": "https://ci.example.test"}));
    assert_eq!(s, 201, "{b}");
    let (s, b, _) = fx.owner(Method::Post, "/_authboundry/control-plane/applications/boundry-ci/contracts",
        json!({"authority_source": "external", "version": "1.0.0", "capabilities": caps}));
    assert_eq!(s, 201, "{b}");
    for agent in ["agent:ci-reader", "agent:ci-operator"] {
        let (s, b, _) = fx.owner(Method::Post, &format!("/_authboundry/agents?tenant={TENANT}"),
            json!({"id": agent, "name": agent, "application": "boundry-ci"}));
        assert!(s == 200 || s == 201, "{s} {b}");
    }
    let (s, b, _) = fx.owner(Method::Post, "/_authboundry/control-plane/applications/boundry-ci/check-credentials", json!({}));
    assert_eq!(s, 201, "{b}");
    let check = b["secret"].as_str().unwrap().to_string();
    // The reader's policy also grants ci.run.cancel: its credential's scopes must still narrow it away.
    fx.grant("boundry-ci", TENANT, "agent:ci-reader", &["ci.run.read", "ci.artifact.read", "ci.run.cancel"]);
    fx.grant("boundry-ci", TENANT, "agent:ci-operator", &["ci.run.read", "ci.run.cancel", "ci.run.dispatch"]);
    let (reader, reader_id) = fx.issue("boundry-ci", "agent:ci-reader", &["ci.run.read", "ci.artifact.read"], json!({}));
    let (operator, _) = fx.issue("boundry-ci", "agent:ci-operator", &["ci.run.read", "ci.run.cancel", "ci.run.dispatch"], json!({}));
    let handle = serve(fx.server.clone() as Arc<dyn HttpHandler>, "127.0.0.1:0").unwrap();
    let url = format!("http://{}", handle.address());
    let tmp = out.with_extension("tmp");
    std::fs::write(&tmp, json!({"url": url, "application": "boundry-ci", "check": check, "reader": reader,
        "readerCredentialId": reader_id, "operator": operator, "owner": fx.owner}).to_string()).unwrap();
    std::fs::rename(&tmp, &out).unwrap();
    let stop = out.with_extension("stop");
    for _ in 0..1200 {
        if stop.exists() { break; }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    handle.shutdown();
}
