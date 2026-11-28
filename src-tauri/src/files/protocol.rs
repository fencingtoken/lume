use percent_encoding::percent_decode_str;
use std::borrow::Cow;
use std::path::{Path, PathBuf};
use tauri::http::{header, HeaderValue, Method, Request, Response, StatusCode};

/// Largest slice sent for one range request, open-ended or not. Media elements
/// and pdf.js continue from where a shorter answer ends (Tauri's own asset
/// protocol caps ranges at 1 MB the same way), so a large video streams in
/// bounded reads instead of being loaded whole.
const MAX_RANGE_CHUNK: u64 = 8 * 1024 * 1024;

/// Byte range requested by a `Range` header, resolved against the file size.
#[derive(Debug, PartialEq, Eq)]
enum ByteRange {
    /// No usable Range header: send the whole file.
    Full,
    /// Inclusive offsets of the slice to send with 206.
    Slice { start: u64, end: u64 },
    /// None of the requested bytes exist: 416.
    Unsatisfiable,
}

/// A run of ASCII digits; RFC 9110 allows nothing else (no sign, no spaces).
fn parse_digits(text: &str) -> Option<u64> {
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

/// Resolves a `Range` header (RFC 9110 section 14.2) against `size`. Only one
/// range is served: the first satisfiable one of a multi-range request. A
/// header that does not parse is ignored, as the RFC asks, so the whole file is
/// sent. Slices are capped at [`MAX_RANGE_CHUNK`].
fn parse_range(header: &str, size: u64) -> ByteRange {
    let Some((unit, set)) = header.split_once('=') else {
        return ByteRange::Full;
    };
    if !unit.trim().eq_ignore_ascii_case("bytes") {
        return ByteRange::Full;
    }
    let mut satisfiable = None;
    let mut specs = 0usize;
    for spec in set
        .split(',')
        .map(str::trim)
        .filter(|spec| !spec.is_empty())
    {
        specs += 1;
        let Some((first, last)) = spec.split_once('-') else {
            return ByteRange::Full;
        };
        let range = if first.is_empty() {
            // Suffix range: the last `n` bytes.
            let Some(suffix) = parse_digits(last) else {
                return ByteRange::Full;
            };
            (suffix > 0 && size > 0).then(|| (size.saturating_sub(suffix), size - 1))
        } else {
            let Some(start) = parse_digits(first) else {
                return ByteRange::Full;
            };
            let end = if last.is_empty() {
                u64::MAX
            } else {
                match parse_digits(last) {
                    Some(end) if end >= start => end,
                    _ => return ByteRange::Full,
                }
            };
            (start < size).then(|| (start, end.min(size - 1)))
        };
        if satisfiable.is_none() {
            satisfiable = range;
        }
    }
    match satisfiable {
        _ if specs == 0 => ByteRange::Full,
        Some((start, end)) => ByteRange::Slice {
            start,
            end: end.min(start.saturating_add(MAX_RANGE_CHUNK - 1)),
        },
        None => ByteRange::Unsatisfiable,
    }
}

/// Reads `start..=end` (or less if the file shrank) without touching the rest.
fn read_slice(path: &Path, start: u64, end: u64) -> std::io::Result<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path)?;
    file.seek(SeekFrom::Start(start))?;
    let length = end - start + 1;
    let mut bytes = Vec::with_capacity(length as usize);
    file.take(length).read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// Largest asset served in one response. Preview assets are images, fonts and
/// page resources; anything bigger is not previewable, and reading it whole
/// could exhaust memory (Rust aborts the process on allocation failure).
const MAX_ASSET_BYTES: u64 = 256 * 1024 * 1024;

/// Serves `request` on the blocking thread pool.
///
/// WebKit invokes scheme handlers on the main thread and the synchronous Tauri
/// registration runs the handler inline there, so every asset read (a large
/// image, a page's scripts) stalled the whole UI until it finished. Register
/// the scheme with `register_asynchronous_uri_scheme_protocol` and this function.
pub fn handle_async(request: Request<Vec<u8>>, responder: tauri::UriSchemeResponder) {
    tauri::async_runtime::spawn_blocking(move || responder.respond(handle(request)));
}

/// Whole file contents, or `None` when it is larger than `limit` (also when it
/// grows past the limit while being read).
fn read_bounded(path: &Path, limit: u64) -> std::io::Result<Option<Vec<u8>>> {
    use std::io::Read;
    let file = std::fs::File::open(path)?;
    let size = file.metadata()?.len();
    if size > limit {
        return Ok(None);
    }
    let mut bytes = Vec::with_capacity(size as usize);
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Ok(None);
    }
    Ok(Some(bytes))
}

/// Origins of the app's own pages. Only they get CORS access, which fetch() and
/// pdf.js need to read lume:// responses; a previewed HTML page (served from
/// lume:// itself or from a sandboxed frame with an opaque origin) never does.
fn is_app_origin(origin: &str) -> bool {
    if matches!(
        origin,
        "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost"
    ) {
        return true;
    }
    // `tauri dev` serves the UI from the loopback dev server (build.devUrl).
    cfg!(debug_assertions)
        && (origin.starts_with("http://127.0.0.1:") || origin.starts_with("http://localhost:"))
}

/// Content type for a served file. Media and PDF types are spelled out because
/// WebKit picks its media pipeline from this header and mime_guess has no or
/// non-standard entries for several of them.
fn content_type(path: &Path, ext: &str) -> String {
    let known = match ext {
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "wav" => "audio/wav",
        "flac" => "audio/flac",
        // Ogg Opus files use the Ogg container type (RFC 7845).
        "ogg" | "oga" | "opus" => "audio/ogg",
        "pdf" => "application/pdf",
        _ => {
            return mime_guess::from_path(path)
                .first_or_octet_stream()
                .to_string()
        }
    };
    known.to_string()
}

/// Answer to a CORS preflight (fetch() with a Range header). The headers that
/// actually grant access are added by `handle`, for app origins only.
fn preflight() -> Response<Cow<'static, [u8]>> {
    Response::builder()
        .status(StatusCode::NO_CONTENT)
        .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET")
        .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range")
        .header(header::ACCESS_CONTROL_MAX_AGE, "600")
        .body(Cow::Borrowed(&[][..]))
        .unwrap()
}

fn range_not_satisfiable(size: u64) -> Response<Cow<'static, [u8]>> {
    Response::builder()
        .status(StatusCode::RANGE_NOT_SATISFIABLE)
        .header(header::CONTENT_RANGE, format!("bytes */{size}"))
        .header(header::ACCEPT_RANGES, "bytes")
        .body(Cow::Borrowed(&[][..]))
        .unwrap()
}

fn error_response(status: StatusCode, message: &str) -> Response<Cow<'static, [u8]>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(Cow::Owned(message.as_bytes().to_vec()))
        .unwrap()
}

pub fn handle(request: Request<Vec<u8>>) -> Response<Cow<'static, [u8]>> {
    let origin = request
        .headers()
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .filter(|origin| is_app_origin(origin))
        .and_then(|origin| HeaderValue::from_str(origin).ok());
    let mut response = if request.method() == Method::OPTIONS {
        preflight()
    } else {
        serve(&request)
    };
    if let Some(origin) = origin {
        let headers = response.headers_mut();
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        headers.insert(header::VARY, HeaderValue::from_static("Origin"));
        headers.insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static("Accept-Ranges, Content-Length, Content-Range"),
        );
    }
    response
}

/// One image blob of an opened workspace's repository, for the image diff
/// (see `git::blob`). Always whole: images need no ranges.
fn serve_git_blob(name: &str, query: Option<&str>) -> Response<Cow<'static, [u8]>> {
    use crate::git::BlobError;
    let blob = match crate::git::read_image_blob(name, query) {
        Ok(blob) => blob,
        Err(BlobError::BadRequest(message)) => {
            return error_response(StatusCode::BAD_REQUEST, message)
        }
        Err(BlobError::Forbidden) => {
            return error_response(
                StatusCode::FORBIDDEN,
                "repository is outside the opened workspaces",
            )
        }
        Err(BlobError::NotFound) => return error_response(StatusCode::NOT_FOUND, "object not found"),
        Err(BlobError::TooLarge) => {
            return error_response(StatusCode::PAYLOAD_TOO_LARGE, "image too large")
        }
    };
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, blob.mime)
        .header(header::CONTENT_LENGTH, blob.bytes.len())
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "no-cache");
    if blob.mime == "image/svg+xml" {
        // Inside <img> an SVG runs no script; opened as a document (a link,
        // a new window) it must not either, nor load anything.
        builder = builder.header(
            "Content-Security-Policy",
            "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; sandbox",
        );
    }
    builder
        .body(Cow::Owned(blob.bytes))
        .unwrap_or_else(|_| error_response(StatusCode::INTERNAL_SERVER_ERROR, "response error"))
}

/// The file path of a decoded lume:// URL path. A Windows path arrives as
/// "/C:/dir/file" (fileUrl in src/lib/ipc.ts puts it after a slash); the
/// slash before the drive letter is dropped.
fn uri_file_path(decoded: &str) -> PathBuf {
    let bytes = decoded.as_bytes();
    let drive = bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':';
    if cfg!(windows) && drive {
        return PathBuf::from(&decoded[1..]);
    }
    PathBuf::from(decoded)
}

fn serve(request: &Request<Vec<u8>>) -> Response<Cow<'static, [u8]>> {
    let raw_path = request.uri().path();
    if raw_path.is_empty() || raw_path == "/" {
        return error_response(StatusCode::NOT_FOUND, "not found");
    }
    if let Some(name) = raw_path.strip_prefix(crate::git::BLOB_ROUTE) {
        return serve_git_blob(name, request.uri().query());
    }
    let decoded = match percent_decode_str(raw_path).decode_utf8() {
        Ok(path) => path.to_string(),
        Err(_) => return error_response(StatusCode::BAD_REQUEST, "invalid path encoding"),
    };
    let path = uri_file_path(&decoded);
    let path = match dunce::canonicalize(&path) {
        Ok(path) => path,
        Err(_) => return error_response(StatusCode::NOT_FOUND, "file not found"),
    };
    if !path.is_file() {
        return error_response(StatusCode::NOT_FOUND, "file not found");
    }
    if crate::files::scope::require_readable_file(&path).is_err() {
        return error_response(
            StatusCode::FORBIDDEN,
            "file is outside the opened workspaces",
        );
    }

    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let allowed = matches!(
        ext.as_str(),
        "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "avif"
            | "bmp"
            | "ico"
            | "svg"
            | "html"
            | "htm"
            | "css"
            | "js"
            | "mjs"
            | "json"
            | "woff"
            | "woff2"
            | "ttf"
            | "otf"
            | "txt"
            | "md"
            | "map"
            | "pdf"
            | "docx"
            | "pptx"
            | "xlsx"
            | "xls"
            | "xlsm"
            | "xlsb"
            | "ods"
            | "mp4"
            | "m4v"
            | "mov"
            | "webm"
            | "mkv"
            | "mp3"
            | "m4a"
            | "aac"
            | "wav"
            | "flac"
            | "ogg"
            | "oga"
            | "opus"
    );
    if !allowed {
        return error_response(StatusCode::FORBIDDEN, "unsupported preview asset");
    }

    let size = match std::fs::metadata(&path) {
        Ok(metadata) => metadata.len(),
        Err(_) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, "cannot read file"),
    };
    let range = request
        .headers()
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .map_or(ByteRange::Full, |value| parse_range(value, size));
    let (status, content_range, bytes) = match range {
        ByteRange::Full => match read_bounded(&path, MAX_ASSET_BYTES) {
            Ok(Some(bytes)) => (StatusCode::OK, None, bytes),
            Ok(None) => return error_response(StatusCode::PAYLOAD_TOO_LARGE, "file too large"),
            Err(_) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, "cannot read file"),
        },
        ByteRange::Slice { start, end } => match read_slice(&path, start, end) {
            // Describe the bytes actually read: the file may have shrunk.
            Ok(bytes) if !bytes.is_empty() => {
                let last = start + bytes.len() as u64 - 1;
                let content_range = format!("bytes {start}-{last}/{size}");
                (StatusCode::PARTIAL_CONTENT, Some(content_range), bytes)
            }
            Ok(_) => return range_not_satisfiable(size),
            Err(_) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, "cannot read file"),
        },
        ByteRange::Unsatisfiable => return range_not_satisfiable(size),
    };

    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type(&path, &ext))
        .header(header::CONTENT_LENGTH, bytes.len())
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "no-cache");
    if let Some(content_range) = content_range {
        builder = builder.header(header::CONTENT_RANGE, content_range);
    }
    if matches!(ext.as_str(), "html" | "htm") {
        // A previewed HTML file may run its own scripts, but it must not be able to
        // read other local files or phone home with their contents.
        builder = builder.header(
            "Content-Security-Policy",
            "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'self'",
        );
    }
    builder
        .body(Cow::Owned(bytes))
        .unwrap_or_else(|_| error_response(StatusCode::INTERNAL_SERVER_ERROR, "response error"))
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lume-protocol-{}-{}-{}",
            name,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The URL path fileUrl (src/lib/ipc.ts) builds: forward slashes, and a
    /// Windows drive path after a leading slash.
    fn url_path(path: &std::path::Path) -> String {
        let path = path.to_string_lossy().replace('\\', "/");
        if path.starts_with('/') {
            path
        } else {
            format!("/{path}")
        }
    }

    fn request(path: &std::path::Path) -> Request<Vec<u8>> {
        let uri = format!("lume://localhost{}", url_path(path));
        Request::builder().uri(uri).body(Vec::new()).unwrap()
    }

    #[test]
    fn protocol_serves_workspace_files_and_blocks_outside_paths() {
        let workspace = temp_dir("inside");
        let outside = temp_dir("outside");
        let markdown = workspace.join("README.md");
        let html = workspace.join("preview.html");
        let secret = outside.join("secret.md");
        std::fs::write(&markdown, "# hello").unwrap();
        std::fs::write(&html, "<!doctype html><title>x</title>").unwrap();
        std::fs::write(&secret, "top secret").unwrap();
        crate::files::scope::register(&workspace);

        let inside = handle(request(&markdown));
        assert_eq!(inside.status(), 200);
        assert!(inside
            .headers()
            .get("access-control-allow-origin")
            .is_none());
        assert_eq!(
            inside.headers().get("x-content-type-options").unwrap(),
            "nosniff"
        );

        let html_response = handle(request(&html));
        assert_eq!(html_response.status(), 200);
        let csp = html_response
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(csp.contains("connect-src 'none'"));
        assert!(csp.contains("default-src 'none'"));

        let blocked = handle(request(&secret));
        assert_eq!(blocked.status(), 403);

        let _ = std::fs::remove_dir_all(&workspace);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn parses_single_suffix_open_and_multi_ranges() {
        let size = 1000;
        let slice = |start, end| ByteRange::Slice { start, end };
        assert_eq!(parse_range("bytes=0-99", size), slice(0, 99));
        assert_eq!(parse_range("bytes=100-", size), slice(100, 999));
        assert_eq!(parse_range("bytes=-100", size), slice(900, 999));
        assert_eq!(parse_range("bytes=-5000", size), slice(0, 999));
        assert_eq!(parse_range("bytes=990-5000", size), slice(990, 999));
        assert_eq!(parse_range("BYTES=0-0", size), slice(0, 0));
        // Multi-range: only the first satisfiable range is served.
        assert_eq!(parse_range("bytes=0-1, 5-6", size), slice(0, 1));
        assert_eq!(parse_range("bytes=5000-6000, 7-8", size), slice(7, 8));
        // Nothing requested exists: 416.
        assert_eq!(parse_range("bytes=1000-", size), ByteRange::Unsatisfiable);
        assert_eq!(parse_range("bytes=-0", size), ByteRange::Unsatisfiable);
        assert_eq!(parse_range("bytes=0-", 0), ByteRange::Unsatisfiable);
        // Invalid headers are ignored and the whole file is sent.
        for header in [
            "bytes=5-3",
            "items=0-1",
            "bytes=abc",
            "bytes=+5-",
            "bytes=",
            "bytes=1-2-3",
            "0-1",
        ] {
            assert_eq!(parse_range(header, size), ByteRange::Full, "{header}");
        }
        // Long ranges, open or closed, are answered in bounded chunks.
        let big = 100 * 1024 * 1024;
        assert_eq!(parse_range("bytes=0-", big), slice(0, MAX_RANGE_CHUNK - 1));
        let closed = format!("bytes=10-{}", big - 1);
        assert_eq!(
            parse_range(&closed, big),
            slice(10, 10 + MAX_RANGE_CHUNK - 1)
        );
    }

    #[test]
    fn media_and_pdf_types_are_explicit() {
        assert_eq!(content_type(Path::new("a.mov"), "mov"), "video/quicktime");
        assert_eq!(content_type(Path::new("a.m4v"), "m4v"), "video/mp4");
        assert_eq!(content_type(Path::new("a.opus"), "opus"), "audio/ogg");
        assert_eq!(content_type(Path::new("a.mp3"), "mp3"), "audio/mpeg");
        assert_eq!(content_type(Path::new("a.pdf"), "pdf"), "application/pdf");
        assert_eq!(content_type(Path::new("a.png"), "png"), "image/png");
    }

    fn get(path: &Path, range: Option<&str>, origin: Option<&str>) -> Request<Vec<u8>> {
        let mut builder =
            Request::builder().uri(format!("lume://localhost{}", url_path(path)));
        if let Some(range) = range {
            builder = builder.header("range", range);
        }
        if let Some(origin) = origin {
            builder = builder.header("origin", origin);
        }
        builder.body(Vec::new()).unwrap()
    }

    #[test]
    fn serves_byte_ranges_from_disk() {
        let workspace = temp_dir("ranges");
        let video = workspace.join("clip.mp4");
        let bytes: Vec<u8> = (0..=255u8).cycle().take(1000).collect();
        std::fs::write(&video, &bytes).unwrap();
        crate::files::scope::register(&workspace);

        let whole = handle(get(&video, None, None));
        assert_eq!(whole.status(), 200);
        assert_eq!(whole.headers()["accept-ranges"], "bytes");
        assert_eq!(whole.headers()["content-type"], "video/mp4");
        assert_eq!(whole.body().len(), 1000);

        let slice = handle(get(&video, Some("bytes=10-19"), None));
        assert_eq!(slice.status(), 206);
        assert_eq!(slice.headers()["content-range"], "bytes 10-19/1000");
        assert_eq!(slice.headers()["content-length"], "10");
        assert_eq!(&slice.body()[..], &bytes[10..20]);

        let tail = handle(get(&video, Some("bytes=-4"), None));
        assert_eq!(tail.headers()["content-range"], "bytes 996-999/1000");
        assert_eq!(&tail.body()[..], &bytes[996..]);

        let beyond = handle(get(&video, Some("bytes=1000-"), None));
        assert_eq!(beyond.status(), 416);
        assert_eq!(beyond.headers()["content-range"], "bytes */1000");

        // Ranges never bypass the scope check.
        let outside = temp_dir("ranges-outside");
        let secret = outside.join("secret.mp4");
        std::fs::write(&secret, &bytes).unwrap();
        assert_eq!(handle(get(&secret, Some("bytes=0-9"), None)).status(), 403);
        let _ = std::fs::remove_dir_all(&workspace);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn office_documents_are_served_whole_inside_the_scope_only() {
        let workspace = temp_dir("office");
        let outside = temp_dir("office-outside");
        crate::files::scope::register(&workspace);
        for ext in ["docx", "pptx", "xlsx", "xls", "xlsm", "xlsb", "ods"] {
            let inside = workspace.join(format!("report.{ext}"));
            std::fs::write(&inside, b"PK\x03\x04office").unwrap();
            let response = handle(get(&inside, None, Some("tauri://localhost")));
            assert_eq!(response.status(), 200, "{ext}");
            assert_eq!(&response.body()[..], b"PK\x03\x04office");
            let mime = response.headers()["content-type"].to_str().unwrap();
            assert!(mime.starts_with("application/"), "{ext}: {mime}");
            assert_eq!(response.headers()["x-content-type-options"], "nosniff");

            let foreign = outside.join(format!("report.{ext}"));
            std::fs::write(&foreign, b"PK").unwrap();
            assert_eq!(handle(get(&foreign, None, None)).status(), 403, "{ext}");
        }
        let _ = std::fs::remove_dir_all(&workspace);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn only_the_app_origin_gets_cors_access() {
        let workspace = temp_dir("cors");
        let pdf = workspace.join("paper.pdf");
        std::fs::write(&pdf, b"%PDF-1.7").unwrap();
        crate::files::scope::register(&workspace);

        let app = handle(get(&pdf, Some("bytes=0-3"), Some("tauri://localhost")));
        assert_eq!(app.status(), 206);
        assert_eq!(app.headers()["content-type"], "application/pdf");
        assert_eq!(
            app.headers()["access-control-allow-origin"],
            "tauri://localhost"
        );
        let exposed = app.headers()["access-control-expose-headers"]
            .to_str()
            .unwrap();
        assert!(exposed.contains("Content-Range") && exposed.contains("Accept-Ranges"));
        // A previewed page (opaque or lume:// origin) or any other site gets none.
        for origin in ["null", "lume://localhost", "https://example.com"] {
            let response = handle(get(&pdf, None, Some(origin)));
            assert_eq!(response.status(), 200);
            assert!(
                response
                    .headers()
                    .get("access-control-allow-origin")
                    .is_none(),
                "{origin}"
            );
        }

        let preflight = Request::builder()
            .method("OPTIONS")
            .uri(format!("lume://localhost{}", url_path(&pdf)))
            .header("origin", "tauri://localhost")
            .header("access-control-request-headers", "range")
            .body(Vec::new())
            .unwrap();
        let answer = handle(preflight);
        assert_eq!(answer.status(), 204);
        assert_eq!(answer.headers()["access-control-allow-headers"], "Range");
        assert_eq!(
            answer.headers()["access-control-allow-origin"],
            "tauri://localhost"
        );
        let _ = std::fs::remove_dir_all(&workspace);
    }

    #[test]
    fn bounded_reads_refuse_files_over_the_limit() {
        let workspace = temp_dir("bounded");
        let file = workspace.join("data.json");
        std::fs::write(&file, b"0123456789").unwrap();
        assert_eq!(
            read_bounded(&file, 10).unwrap().as_deref(),
            Some(&b"0123456789"[..])
        );
        assert!(read_bounded(&file, 9).unwrap().is_none());
        let _ = std::fs::remove_dir_all(&workspace);
    }

    #[test]
    fn protocol_resolves_traversal_before_the_scope_check() {
        let workspace = temp_dir("traversal");
        let outside = temp_dir("traversal-outside");
        std::fs::create_dir_all(workspace.join("docs")).unwrap();
        std::fs::write(outside.join("secret.md"), "top secret").unwrap();
        std::fs::write(workspace.join("docs/a b.md"), "# ok").unwrap();
        crate::files::scope::register(&workspace);

        let escape = format!(
            "lume://localhost{}/docs/..%2F..%2F{}/secret.md",
            url_path(&workspace),
            outside.file_name().unwrap().to_string_lossy()
        );
        let request = Request::builder().uri(escape).body(Vec::new()).unwrap();
        assert_eq!(handle(request).status(), 403);

        let encoded = format!(
            "lume://localhost{}/docs/a%20b.md",
            url_path(&workspace)
        );
        let request = Request::builder().uri(encoded).body(Vec::new()).unwrap();
        assert_eq!(handle(request).status(), 200);
        let _ = std::fs::remove_dir_all(&workspace);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn protocol_rejects_disallowed_extensions_even_inside_workspace() {
        let workspace = temp_dir("ext");
        let private_key = workspace.join("id_rsa");
        std::fs::write(&private_key, "-----BEGIN").unwrap();
        crate::files::scope::register(&workspace);

        let response = handle(request(&private_key));
        assert_eq!(response.status(), 403);

        let _ = std::fs::remove_dir_all(&workspace);
    }
}
