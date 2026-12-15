import assert from "node:assert/strict";
import test from "node:test";

import { messageClassificationProblems, scanRustFiles } from "../src/message-classification.ts";
import type { MessageClassificationReport } from "../src/message-classification.ts";
import { isTestPath, sanitizeRust } from "../src/rust-source.ts";

function scan(source: string, path = "src/lib.rs"): MessageClassificationReport {
  return scanRustFiles([{ path, source }]);
}

// `file:line` of every unexempted finding.
function lines(report: MessageClassificationReport): string[] {
  return report.findings.map(({ file, line }) => `${file}:${line}`);
}

function assertClean(report: MessageClassificationReport): void {
  assert.deepEqual(messageClassificationProblems(report), []);
}

// ---------------------------------------------------------------------------
// The known instances, modelled on the code that shipped them.

test("AsterDrive infer_storage_error_kind: the substring helper and the call on a message", () => {
  const report = scan(String.raw`
pub fn infer_storage_error_kind(message: &str) -> StorageErrorKind {
    let message = message.to_ascii_lowercase();
    if contains_any(&message, &["too many requests", "429"]) {
        return StorageErrorKind::RateLimited;
    }
    StorageErrorKind::Unknown
}

fn contains_any(message: &str, needles: &[&str]) -> bool {
    needles.iter().any(|needle| message.contains(needle))
}

impl AsterError {
    pub fn storage_error_kind(&self) -> Option<StorageErrorKind> {
        match self {
            Self::StorageDriverError(message) => Some(
                self.structured_storage_error_kind()
                    .unwrap_or_else(|| infer_storage_error_kind(message.message())),
            ),
            _ => None,
        }
    }
}
`);
  assert.deepEqual(lines(report), ["src/lib.rs:11", "src/lib.rs:19"]);
  assert.equal(report.findings[0]?.form, "message variable .contains(");
  assert.equal(report.findings[1]?.form, "infer_storage_error_kind(.message())");
});

test("AsterDrive config_repo / AsterYggdrasil system_config_repo: DbError text parsed for semantics", () => {
  const report = scan(String.raw`
fn map_store_error(error: aster_forge_db::DbError) -> AsterError {
    let message = error.to_string();
    if message.contains("cannot delete system configuration") {
        return AsterError::auth_forbidden("cannot delete system configuration");
    }
    if let Some(key) = config_key_from_message(&message) {
        return AsterError::record_not_found(format!("config key '{key}'"));
    }
    AsterError::from(error)
}

fn config_key_from_message(message: &str) -> Option<&str> {
    let prefix = "config key '";
    let start = message.find(prefix)? + prefix.len();
    let rest = &message[start..];
    let end = rest.find('\'')?;
    Some(&rest[..end])
}
`, "src/db/repository/config_repo.rs");
  assert.deepEqual(lines(report), ["src/db/repository/config_repo.rs:4", "src/db/repository/config_repo.rs:15"]);
});

test("AsterDrive sftp driver: multi-line chains, lowercased text and a classifier fed rendered text", () => {
  const report = scan(String.raw`
fn classify_io_error(error: &std::io::Error) -> StorageErrorKind {
    if matches!(
        error.kind(),
        std::io::ErrorKind::UnexpectedEof | std::io::ErrorKind::InvalidData
    ) && (error
        .to_string()
        .contains("reader ended before declared size")
        || error.to_string().contains("reader exceeded declared size"))
    {
        return StorageErrorKind::Precondition;
    }
    match error.kind() {
        std::io::ErrorKind::NotFound => StorageErrorKind::NotFound,
        _ => classify_error_message(&error.to_string()),
    }
}

fn classify_error_message(message: &str) -> StorageErrorKind {
    let message = message.to_ascii_lowercase();
    if message.contains("no such file") || message.contains("not found") {
        StorageErrorKind::NotFound
    } else {
        StorageErrorKind::Unknown
    }
}

fn is_sftp_not_found(error: &SftpError) -> bool {
    matches!(
        error,
        SftpError::Status(status) if status.status_code == StatusCode::NoSuchFile
    ) || error
        .to_string()
        .to_ascii_lowercase()
        .contains("no such file")
}
`, "src/storage/drivers/sftp.rs");
  assert.deepEqual(lines(report).map((line) => line.split(":")[1]), ["8", "9", "15", "21", "21", "35"]);
  assert.equal(report.findings[2]?.form, "classify_error_message(.to_string())");
});

test("AsterDrive azure_blob, onedrive, s3 and remote_protocol: text bound to a local first", () => {
  const report = scanRustFiles([
    {
      path: "src/storage/drivers/azure_blob/mod.rs",
      source: String.raw`
impl AzureBlobDriver {
    fn map_azure_error(ctx: &str, error: azure_core::Error) -> StorageError {
        let marker = error.to_string();
        let kind = if marker.contains("reader exceeded declared size")
            || marker.contains("reader ended before declared size")
        {
            StorageErrorKind::Precondition
        } else {
            Self::classify_azure_error(&error)
        };
        storage_driver_error(kind, format!("{ctx}: {marker}"))
    }
}
`,
    },
    {
      path: "src/storage/drivers/onedrive/error.rs",
      source: String.raw`
pub(super) fn map_reqwest_error(ctx: &str, error: reqwest::Error) -> StorageError {
    let error = error.without_url();
    let message = error.to_string();
    if message.contains("reader exceeded declared size") {
        return storage_driver_error(StorageErrorKind::Precondition, format!("{ctx}: {message}"));
    }
    storage_driver_error(StorageErrorKind::Unknown, message)
}
`,
    },
    {
      path: "src/storage/drivers/s3/error.rs",
      source: String.raw`
impl S3Driver {
    pub(super) fn map_sdk_error<E>(ctx: &str, err: SdkError<E>) -> StorageError {
        let detail = Self::format_sdk_error(&err);
        let kind = if detail.contains("reader exceeded declared size") {
            StorageErrorKind::Precondition
        } else {
            Self::classify_sdk_error(&err)
        };
        storage_driver_error(kind, format!("{ctx}: {detail}"))
    }
}
`,
    },
    {
      path: "src/storage/remote_protocol/errors.rs",
      source: String.raw`
pub(super) fn map_reqwest_error(error: reqwest::Error) -> AsterError {
    let message = error.to_string();
    let kind = if message.contains("reader exceeded declared size") {
        StorageErrorKind::Precondition
    } else {
        StorageErrorKind::Unknown
    };
    storage_driver_error_with_code(kind, message)
}
`,
    },
  ]);
  assert.deepEqual(lines(report), [
    "src/storage/drivers/azure_blob/mod.rs:5",
    "src/storage/drivers/azure_blob/mod.rs:6",
    "src/storage/drivers/onedrive/error.rs:5",
    "src/storage/drivers/s3/error.rs:5",
    "src/storage/remote_protocol/errors.rs:4",
  ]);
  assert.equal(report.findings[0]?.form, "marker (bound to .to_string()) .contains(");
  assert.equal(report.findings[3]?.form, "detail (bound to format_sdk_error(…)) .contains(");
});

test("AsterYggdrasil contact verification: a unique violation detected by text", () => {
  const report = scan(String.raw`
pub async fn request_email_change(txn: &DatabaseTransaction) -> Result<()> {
    user::Entity::update_many()
        .exec(txn)
        .await
        .map_err(|error| {
            let message = error.to_string();
            if message.contains("idx_users_pending_email")
                || message.contains("UNIQUE")
                || message.contains("unique")
            {
                AsterError::validation_error("email is already in use by another account")
            } else {
                AsterError::from(error)
            }
        })?;
    Ok(())
}
`, "src/services/auth/local/contact_verification.rs");
  assert.deepEqual(lines(report).map((line) => line.split(":")[1]), ["8", "9", "10"]);
});

test("prefix checks against constants, message accessors and AsterForge webdav", () => {
  const report = scan(String.raw`
pub(super) fn is_task_lease_renewal_timed_out(error: &AsterError) -> bool {
    error
        .message()
        .starts_with(TASK_LEASE_RENEWAL_TIMEOUT_MESSAGE_PREFIX)
}

fn bounded(request: Request, maximum: usize) -> Result<Bytes, DavBodyError> {
    to_bytes(request.into_body(), maximum).await.map_err(|error| {
        if error.to_string().contains("length limit") {
            DavBodyError::BodyTooLarge
        } else {
            DavBodyError::ReadFailed
        }
    })
}

fn is_archive_sink_disconnect_error_text(error_text: &str) -> bool {
    let text = error_text.to_ascii_lowercase();
    text.contains("broken pipe")
}
`);
  assert.deepEqual(lines(report).map((line) => line.split(":")[1]), ["5", "10", "20"]);
});

// ---------------------------------------------------------------------------
// The other forms.

test("equality, matches!, match and reversed comparisons against literals", () => {
  const report = scan(String.raw`
fn a(error: &Error) -> bool { error.to_string() == "timed out" }
fn b(msg: &str) -> bool { "timed out" != msg }
fn c(message: String) -> bool { matches!(message.as_str(), "timeout" | "reset") }
fn d(err: &AsterError) -> u16 {
    match err.message().trim() {
        "not found" => 404,
        _ => 500,
    }
}
fn e(error: &Error) -> bool { format!("{error:?}").contains("Timeout") }
fn f(error: &Error) -> bool { format!("{}", error).starts_with("io") }
fn g(result: Result<(), Error>) -> bool { result.unwrap_err().to_string().ends_with("busy") }
fn h(message: &str) -> bool { message == r#"quoted "busy""# }
`);
  assert.deepEqual(lines(report).map((line) => line.split(":")[1]), ["2", "3", "4", "6", "11", "12", "13", "14"]);
  assert.deepEqual(report.findings.map(({ form }) => form), [
    ".to_string() == \"…\"",
    "\"…\" != msg variable",
    "matches!(message variable, \"…\")",
    "match .message() { \"…\" }",
    "format! .contains(",
    "format! .starts_with(",
    ".unwrap_err().to_string() .ends_with(",
    "message variable == \"…\"",
  ]);
});

test("macro bodies and ? chains are scanned", () => {
  const report = scan(String.raw`
macro_rules! is_busy {
    ($e:expr) => {
        $e.to_string().contains("busy")
    };
}

fn check(error: &Error) -> anyhow::Result<()> {
    ensure!(!error.to_string().contains("fatal"), "fatal error");
    Ok(())
}

fn load() -> Result<bool> {
    Ok(fetch()?.message().contains("missing"))
}
`);
  assert.deepEqual(lines(report).map((line) => line.split(":")[1]), ["4", "9", "14"]);
});

// ---------------------------------------------------------------------------
// What passes.

test("ordinary string handling of non-error text passes", () => {
  assertClean(scan(String.raw`
fn normalize<'a>(path: &'a str, endpoint: &str, name: &str, messages: &[String], message: &Message) -> &'a str {
    if path.starts_with('/') || endpoint.contains("://") || name == "Cors" {
        return path;
    }
    let label = value.to_string();
    if label.contains("x") || messages.contains(&label) || headers.find("Vary").is_some() {
        return "x";
    }
    let quote = '"';
    let escaped = '\'';
    let message = Message { message: text, kind };
    send_message(message);
    path
}
`));
});

test("comments and string literals containing the patterns are ignored", () => {
  assertClean(scan(String.raw`
// Never write error.to_string().contains("x") here.
/* nor message.contains("UNIQUE") /* nested */ error.to_string() == "x" */
/// Docs mention err.message().starts_with("prefix").
fn render() -> &'static str {
    let _sql = "error.to_string().contains(\"x\")";
    let _raw = r#"message.contains("UNIQUE") and "quotes""#;
    let _bytes = br"msg == \"x\"";
    "done"
}
`));
});

test("test code is skipped by path, by cfg(test) and test attributes, and through declared test modules", () => {
  const assertion = "fn check(error: Error) { assert!(error.to_string().contains(\"boom\")); }\n";
  const report = scanRustFiles([
    { path: "tests/storage/sftp.rs", source: assertion },
    { path: "src/storage/remote_protocol/tests.rs", source: assertion },
    { path: "src/storage/drivers/onedrive/upload_tests.rs", source: assertion },
    { path: "src/test_support/mod.rs", source: assertion },
    { path: "crates/a/src/test_support.rs", source: assertion },
    { path: "src/whole.rs", source: `#![cfg(test)]\n${assertion}` },
    {
      path: "src/service.rs",
      source: String.raw`
pub fn run() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fails() {
        let error = run_failing().unwrap_err();
        assert!(error.to_string().contains("boom"));
        assert!(error.message().starts_with("prefix"));
    }
}

#[cfg(test)]
#[path = "service_cases.rs"]
mod cases;

#[cfg(test)]
mod helpers;

#[cfg(all(test, feature = "mysql"))]
fn mysql_only(error: &Error) -> bool { error.to_string().contains("mysql") }

#[tokio::test]
async fn standalone() {
    assert!(load().await.unwrap_err().to_string().contains("x"));
}
`,
    },
    { path: "src/service_cases.rs", source: assertion },
    { path: "src/service/helpers.rs", source: `${assertion}mod nested;\n` },
    { path: "src/service/helpers/nested.rs", source: assertion },
  ]);
  assertClean(report);
});

test("cfg(not(test)) and cfg(any(test, ...)) are production code", () => {
  const report = scan(String.raw`
#[cfg(all(not(test), feature = "x"))]
fn a(error: &Error) -> bool { error.to_string().contains("x") }

#[cfg(any(test, feature = "x"))]
fn b(error: &Error) -> bool { error.to_string().contains("x") }
`);
  assert.deepEqual(lines(report).map((line) => line.split(":")[1]), ["3", "6"]);
});

test("markers on the line, above it, inside a chain and above the enclosing fn exempt findings", () => {
  const report = scan(String.raw`
fn a(error: &Error) -> bool {
    error.to_string().contains("x") // aster-allow(message-classification): upstream gives no code (AsterDrive#800)
}

fn b(error: &Error) -> bool {
    // aster-allow(message-classification): upstream gives no code,
    // see AsterDrive#800.
    error.to_string().contains("x")
}

fn c(error: &Error) -> bool {
    error
        .to_string()
        // aster-allow(message-classification): reader errors carry no kind (AsterDrive#800)
        .contains("reader exceeded declared size")
}

/// Classifies legacy messages.
// aster-allow(message-classification): legacy fallback, removed by AsterDrive#800
#[inline]
fn d(message: &str) -> Kind {
    if message.contains("a") || message.contains("b") {
        return Kind::A;
    }
    Kind::B
}
`);
  assertClean(report);
  assert.equal(report.allowed.length, 5);
});

test("a marker does not reach past code or onto the next function", () => {
  const report = scan(String.raw`
// aster-allow(message-classification): only covers a
fn a() {}

fn b(error: &Error) -> bool {
    error.to_string().contains("x")
}
`);
  assert.deepEqual(messageClassificationProblems(report), [
    "src/lib.rs:6: classifies an error by its message text: error.to_string().contains(\"x\") [.to_string() .contains(]",
    "src/lib.rs:2: unused aster-allow(message-classification) marker (it covers no finding; remove it)",
  ]);
});

test("a marker without a reason fails, and doc comments are not markers", () => {
  const report = scan(String.raw`
fn a(error: &Error) -> bool {
    // aster-allow(message-classification):
    error.to_string().contains("x")
}

fn b(error: &Error) -> bool {
    // aster-allow(message-classification)
    error.to_string().contains("y")
}

/// aster-allow(message-classification): documentation, not a marker
fn c(error: &Error) -> bool {
    error.to_string().contains("z")
}
`);
  assert.equal(report.emptyReasons.length, 2);
  assert.deepEqual(lines(report), ["src/lib.rs:14"]);
  assert.deepEqual(messageClassificationProblems(report).slice(1), [
    "src/lib.rs:3: aster-allow(message-classification) marker has no reason",
    "src/lib.rs:8: aster-allow(message-classification) marker has no reason",
  ]);
});

test("a marker left in test code is unused", () => {
  const report = scan(String.raw`
#[cfg(test)]
mod tests {
    #[test]
    fn t() {
        // aster-allow(message-classification): not needed in tests
        assert!(error.to_string().contains("x"));
    }
}
`);
  assert.equal(report.unusedMarkers.length, 1);
  assert.deepEqual(report.findings, []);
});

test("sanitizeRust keeps offsets and line breaks", () => {
  const source = "let a = \"x\ny\"; // c\nlet b = r#\"q\"#; 'l: loop {}\n";
  const { code, comments } = sanitizeRust(source);
  assert.equal(code.length, source.length);
  assert.equal(code.split("\n").length, source.split("\n").length);
  assert.equal(code, "let a = \" \n \";     \nlet b = r#\" \"#; 'l: loop {}\n");
  assert.deepEqual(comments, [{ line: 1, text: " c", doc: false }]);
});

test("isTestPath recognises test locations only", () => {
  assert.equal(isTestPath("tests/api.rs"), true);
  assert.equal(isTestPath("crates/a/tests/it.rs"), true);
  assert.equal(isTestPath("src/a/tests.rs"), true);
  assert.equal(isTestPath("src/a/upload_tests.rs"), true);
  assert.equal(isTestPath("src/test_support/db.rs"), true);
  assert.equal(isTestPath("src/test_support.rs"), true);
  assert.equal(isTestPath("src/contest.rs"), false);
  assert.equal(isTestPath("src/testing.rs"), false);
});

test("an error's text compared with any value, and message fields handed to a classifier", () => {
  const report = scan(String.raw`
pub fn is_duplicate_name_error(err: &AsterError, name: &str) -> bool {
    matches!(err, AsterError::ValidationError(_)) && err.message() == duplicate_name_message(name)
}

fn classify_sftp_error(error: &SftpError) -> StorageErrorKind {
    match error {
        SftpError::Status(status) => classify_error_message(&status.error_message),
        _ => StorageErrorKind::Unknown,
    }
}

fn same(message: &str, expected: &str, left: &Entry, right: &Entry) -> bool {
    message == expected && left.message == right.message
}
`);
  assert.deepEqual(report.findings.map(({ line, form }) => `${line} ${form}`), [
    "3 .message() == …",
    "8 classify_error_message(error_message variable)",
  ]);
});

test("a marker above a statement covers its head up to the first block or semicolon", () => {
  const report = scan(String.raw`
fn map(error: DbError) -> AsterError {
    let message = error.to_string();
    // aster-allow(message-classification): the driver exposes no constraint name (#123)
    if message.contains("idx_users_pending_email")
        || message.contains("UNIQUE")
        || message.contains("unique")
    {
        if message.contains("inner") {
            return AsterError::conflict();
        }
    }
    AsterError::from(error)
}
`);
  assert.equal(report.allowed.length, 3);
  assert.deepEqual(lines(report), ["src/lib.rs:9"]);
});

test("CRLF files keep their markers", () => {
  const source = [
    "fn a(error: &Error) -> bool {",
    "    // aster-allow(message-classification): provider gives no code (#1)",
    "    error.to_string().contains(\"x\")",
    "}",
    "fn b(error: &Error) -> bool {",
    "    // aster-allow(message-classification)",
    "    error.to_string().contains(\"y\")",
    "}",
    "",
  ].join("\r\n");
  const report = scan(source);
  assert.equal(report.allowed.length, 2);
  assert.deepEqual(report.emptyReasons.map(({ line }) => line), [6]);
});

test("escaped character literals end at their closing quote", () => {
  const report = scan(String.raw`
fn a(path: &str, err: &Error) -> bool { path.ends_with('\\') && err.to_string().contains("x") }
fn b(c: char, err: &Error) -> bool { c == '\'' && err.to_string().contains("y") || c == '\u{1F600}' }
`);
  assert.deepEqual(lines(report).map((line) => line.split(":")[1]), ["2", "3"]);
});

test("cfg predicates are test-only only when they require test", () => {
  const report = scan(String.raw`
#[cfg(all(any(test, feature = "runtime"), unix))]
fn a(error: &Error) -> bool { error.to_string().contains("a") }

#[cfg(any(test, all(test, unix)))]
fn b(error: &Error) -> bool { error.to_string().contains("b") }

#[cfg(all(unix, test))]
fn c(error: &Error) -> bool { error.to_string().contains("c") }
`);
  assert.deepEqual(lines(report).map((line) => line.split(":")[1]), ["3"]);
});

test("every match arm and matches! pattern is checked for literals", () => {
  const report = scan(String.raw`
fn a(error: &AsterError) -> bool {
    match error.message() {
        value if value.is_empty() => false,
        CONSTANT => { true }
        "429" => true,
        _ => false,
    }
}
fn b(error: &AsterError) -> bool { matches!(error.message(), value if value == "x") }
fn c(error: &AsterError) -> bool { matches!(error.message(), PREFIX | OTHER) }
fn d(error: &AsterError) -> bool {
    match error.message() {
        CONSTANT => true,
        _ => matches!(other, "x"),
    }
}
`);
  assert.deepEqual(lines(report).map((line) => line.split(":")[1]), ["3"]);
});

test("field receivers, reversed comparisons and rebinding of rendered text", () => {
  const report = scan(String.raw`
fn a(&self) -> bool {
    let rendered = self.last_error.to_string();
    rendered.contains("429")
}
fn b(error: &AsterError, expected: &str) -> bool { expected == error.message() }
fn c(error: &Error) -> bool {
    let rendered = error.to_string();
    let rendered = "ready";
    rendered.contains("ready")
}
`);
  assert.deepEqual(lines(report).map((line) => line.split(":")[1]), ["4", "6"]);
});

test("test-only module resolution keeps production references and reads files outside the scope", () => {
  const classify = "pub fn f(error: &Error) -> bool { error.to_string().contains(\"x\") }\n";
  const report = scanRustFiles([
    { path: "src/lib.rs", source: "mod shared;\n#[cfg(test)]\n#[path = \"shared.rs\"]\nmod test_shared;\n#[path = \"support.rs\"]\n#[cfg(test)]\nmod fixtures;\n#[cfg(test)]\n#[path = \"support/helper.rs\"]\nmod helper;\n" },
    { path: "src/shared.rs", source: classify },
    { path: "src/support.rs", source: classify },
    { path: "src/fixtures.rs", source: classify },
    { path: "src/support/helper.rs", source: classify },
  ], (path) => path !== "src/lib.rs");
  assert.equal(report.files, 4);
  assert.deepEqual(lines(report), ["src/shared.rs:1", "src/fixtures.rs:1"]);
});
