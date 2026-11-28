//! Image blobs for the image diff, served raw over `lume://`.
//!
//! GitDiff used to carry both image sides as base64 data URLs inside the IPC
//! JSON: the bytes, their base64 text and the serialized reply all sat in Rust
//! memory at once, the WebView parsed a multi-megabyte JSON string and kept the
//! data URL alive in React state. The diff now carries URLs instead. Committed,
//! staged and HEAD versions are addressed by blob id under [`BLOB_ROUTE`]; the
//! working-tree version is the file itself on the ordinary `lume://` file route.

use git2::{ObjectType, Oid, Repository};
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use std::path::Path;

use super::repo::{image_mime_for_path, open_repo};

/// Path prefix of the blob route. It cannot collide with the file route in
/// practice: that one serves absolute paths inside opened workspaces, and no
/// workspace lives in a `/__git-blob` folder at the filesystem root.
pub(crate) const BLOB_ROUTE: &str = "/__git-blob/";

/// Largest image either side of an image diff links to (16 MiB). Bigger
/// images fall back to the plain "binary file" notice.
const MAX_DIFF_IMAGE_BYTES: u64 = 16 * 1024 * 1024;

/// Characters `encodeURIComponent` leaves alone, so URLs built here look like
/// the ones `fileUrl` builds in the renderer.
const COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

pub(super) fn scheme_host() -> &'static str {
    // Windows WebView2 maps custom schemes to http://<scheme>.localhost.
    if cfg!(windows) {
        "http://lume.localhost"
    } else {
        "lume://localhost"
    }
}

/// URL path of an absolute file path. A Windows path ("C:\\dir\\a.png") goes
/// after a slash like a POSIX one; the protocol handler drops it again.
fn encode_path(path: &str) -> String {
    let encoded = path
        .replace('\\', "/")
        .split('/')
        .map(|segment| utf8_percent_encode(segment, COMPONENT).to_string())
        .collect::<Vec<_>>()
        .join("/");
    if encoded.starts_with('/') {
        encoded
    } else {
        format!("/{encoded}")
    }
}

/// Lower-case extension of `path` when it names an image type the diff shows.
fn image_ext(path: &str) -> Option<String> {
    image_mime_for_path(path)?;
    Path::new(path)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
}

/// URL of one committed, staged or HEAD image version. `type_path` only picks
/// the image type. `None` for a missing side, a non-image path, an empty
/// blob or one over [`MAX_DIFF_IMAGE_BYTES`]. Only the object header is read.
pub(super) fn blob_image_url(
    repo: &Repository,
    workspace: &Path,
    oid: Option<Oid>,
    type_path: &str,
) -> Option<String> {
    let oid = oid.filter(|oid| !oid.is_zero())?;
    let ext = image_ext(type_path)?;
    let (size, kind) = repo.odb().ok()?.read_header(oid).ok()?;
    if kind != ObjectType::Blob || size == 0 || size as u64 > MAX_DIFF_IMAGE_BYTES {
        return None;
    }
    let workspace = utf8_percent_encode(&workspace.to_string_lossy(), COMPONENT).to_string();
    Some(format!(
        "{}{BLOB_ROUTE}{oid}.{ext}?ws={workspace}",
        scheme_host()
    ))
}

/// URL of the working-tree image, on the file route. A symlink is not an image
/// (git diffs its target path), so only regular files get one. The size and
/// mtime query is a cache key: the path stays the same while the file changes,
/// and the protocol ignores the query.
pub(super) fn worktree_image_url(absolute: &Path, type_path: &str) -> Option<String> {
    image_ext(type_path)?;
    let metadata = std::fs::symlink_metadata(absolute).ok()?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_DIFF_IMAGE_BYTES {
        return None;
    }
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    Some(format!(
        "{}{}?v={}-{modified}",
        scheme_host(),
        encode_path(&absolute.to_string_lossy()),
        metadata.len()
    ))
}

/// Why a blob request was refused; the protocol maps each to an HTTP status.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum BlobError {
    /// Malformed id, extension or query (400).
    BadRequest(&'static str),
    /// The workspace is not an opened one (403).
    Forbidden,
    /// No such repository or blob (404).
    NotFound,
    /// Over [`MAX_DIFF_IMAGE_BYTES`] (413).
    TooLarge,
}

pub(crate) struct ImageBlob {
    pub bytes: Vec<u8>,
    pub mime: &'static str,
}

/// Reads the blob named by `name` (`<40 hex oid>.<image ext>`, the part of
/// the path after [`BLOB_ROUTE`]) from the repository of the workspace given
/// by the `ws` query parameter. The workspace passes the same scope check as
/// every git command, so only repositories of opened workspaces are readable,
/// and the response type comes from the image allow-list, never from content.
pub(crate) fn read_image_blob(name: &str, query: Option<&str>) -> Result<ImageBlob, BlobError> {
    let (hex, ext) = name
        .split_once('.')
        .ok_or(BlobError::BadRequest("missing image type"))?;
    // Oid::from_str also takes abbreviated ids; only a full id names one object.
    if hex.len() != 40 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(BlobError::BadRequest("invalid object id"));
    }
    let oid = Oid::from_str(hex).map_err(|_| BlobError::BadRequest("invalid object id"))?;
    let mime = image_mime_for_path(name)
        .filter(|_| ext.bytes().all(|byte| byte.is_ascii_lowercase()))
        .ok_or(BlobError::BadRequest("unsupported image type"))?;

    let workspace = query
        .into_iter()
        .flat_map(|query| query.split('&'))
        .find_map(|pair| pair.strip_prefix("ws="))
        .ok_or(BlobError::BadRequest("missing workspace"))?;
    let workspace = percent_decode_str(workspace)
        .decode_utf8()
        .map_err(|_| BlobError::BadRequest("invalid workspace encoding"))?;
    let canonical = dunce::canonicalize(workspace.as_ref()).map_err(|_| BlobError::Forbidden)?;
    if crate::files::scope::require(&canonical).is_err() {
        return Err(BlobError::Forbidden);
    }
    let (repo, _) = open_repo(&canonical.to_string_lossy()).map_err(|_| BlobError::NotFound)?;

    let (size, kind) = repo
        .odb()
        .and_then(|odb| odb.read_header(oid))
        .map_err(|_| BlobError::NotFound)?;
    if kind != ObjectType::Blob {
        return Err(BlobError::NotFound);
    }
    if size as u64 > MAX_DIFF_IMAGE_BYTES {
        return Err(BlobError::TooLarge);
    }
    let blob = repo.find_blob(oid).map_err(|_| BlobError::NotFound)?;
    Ok(ImageBlob {
        bytes: blob.content().to_vec(),
        mime,
    })
}

#[cfg(test)]
mod tests {
    use super::super::test_support::*;
    use super::*;
    use crate::files::protocol::handle;
    use crate::git::{git_commit_diff_sync, git_worktree_diff_sync};
    use std::fs;
    use tauri::http::Request;

    fn get(
        url: &str,
        origin: Option<&str>,
    ) -> tauri::http::Response<std::borrow::Cow<'static, [u8]>> {
        let mut builder = Request::builder().uri(url);
        if let Some(origin) = origin {
            builder = builder.header("origin", origin);
        }
        handle(builder.body(Vec::new()).unwrap())
    }

    fn blob_url(oid: impl std::fmt::Display, ext: &str, workspace: &str) -> String {
        format!(
            "lume://localhost{BLOB_ROUTE}{oid}.{ext}?ws={}",
            utf8_percent_encode(workspace, COMPONENT)
        )
    }

    /// Larger than one text-diff side (1.5 MiB): the old data URLs were built
    /// from the capped bytes, so such an image arrived cut off.
    fn big_png(seed: u8) -> Vec<u8> {
        let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        bytes.extend((0..2 * 1024 * 1024).map(|i: u32| (i as u8).wrapping_mul(seed)));
        bytes
    }

    #[test]
    fn diff_urls_serve_the_whole_image_to_the_app_origin() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let (before, after) = (big_png(3), big_png(7));
        write_bytes(&repo, "img/cover.png", &before);
        stage(&repo, "img/cover.png");
        stage_commit(&repo, "first");
        write_bytes(&repo, "img/cover.png", &after);
        stage(&repo, "img/cover.png");
        let second = stage_commit(&repo, "second");

        let commit =
            git_commit_diff_sync(temp.display(), second.to_string(), "img/cover.png".into())
                .expect("commit diff");
        assert!(commit.binary);
        for (url, bytes) in [
            (commit.original_image.expect("original url"), &before),
            (commit.modified_image.expect("modified url"), &after),
        ] {
            assert!(url.contains(BLOB_ROUTE), "{url}");
            let response = get(&url, Some("tauri://localhost"));
            assert_eq!(response.status(), 200, "{url}");
            assert_eq!(response.body().len(), bytes.len());
            assert_eq!(&response.body()[..], &bytes[..]);
            assert_eq!(response.headers()["content-type"], "image/png");
            assert_eq!(response.headers()["x-content-type-options"], "nosniff");
            // Pixel mode draws both sides into a canvas: crossOrigin images
            // need the CORS grant or the canvas is tainted.
            assert_eq!(
                response.headers()["access-control-allow-origin"],
                "tauri://localhost"
            );
            let foreign = get(&url, Some("https://example.com"));
            assert!(foreign
                .headers()
                .get("access-control-allow-origin")
                .is_none());
        }

        // The working-tree side is the file route, with a cache key.
        let edited = big_png(11);
        write_bytes(&repo, "img/cover.png", &edited);
        let worktree =
            git_worktree_diff_sync(temp.display(), "img/cover.png".into()).expect("worktree diff");
        let url = worktree.modified_image.expect("worktree url");
        assert!(!url.contains(BLOB_ROUTE), "{url}");
        let response = get(&url, Some("tauri://localhost"));
        assert_eq!(response.status(), 200, "{url}");
        assert_eq!(&response.body()[..], &edited[..]);
        assert_eq!(
            response.headers()["access-control-allow-origin"],
            "tauri://localhost"
        );
        let head = get(&worktree.original_image.expect("head url"), None);
        assert_eq!(&head.body()[..], &after[..]);
    }

    #[test]
    fn blob_route_refuses_unopened_repositories_and_malformed_requests() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let oid = repo.blob(b"\x89PNG image").unwrap();
        let tree = repo.treebuilder(None).unwrap().write().unwrap();
        let workspace = temp.display();
        assert_eq!(get(&blob_url(oid, "png", &workspace), None).status(), 200);

        // A repository that was never opened as a workspace.
        let outside = std::env::temp_dir().join(format!(
            "lume-blob-outside-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&outside).unwrap();
        let foreign = Repository::init(&outside).unwrap();
        let secret = foreign.blob(b"\x89PNG secret").unwrap();
        let outside_ws = outside.to_string_lossy().to_string();
        assert_eq!(
            get(&blob_url(secret, "png", &outside_ws), None).status(),
            403
        );
        // Nor through a ".." walk out of an opened one.
        let walk = format!(
            "{workspace}/../{}",
            outside.file_name().unwrap().to_string_lossy()
        );
        assert_eq!(get(&blob_url(secret, "png", &walk), None).status(), 403);
        // An opened repository does not hand out another repository's objects.
        assert_eq!(
            get(&blob_url(secret, "png", &workspace), None).status(),
            404
        );

        let short = &oid.to_string()[..12];
        for bad in [
            format!("lume://localhost{BLOB_ROUTE}{short}.png?ws={workspace}"),
            format!(
                "lume://localhost{BLOB_ROUTE}{}.png?ws={workspace}",
                "z".repeat(40)
            ),
            format!("lume://localhost{BLOB_ROUTE}{oid}?ws={workspace}"),
            blob_url(oid, "html", &workspace),
            blob_url(oid, "PNG", &workspace),
            format!("lume://localhost{BLOB_ROUTE}{oid}.png"),
        ] {
            assert_eq!(get(&bad, None).status(), 400, "{bad}");
        }
        // Only blobs: a tree id or an unknown id is not found.
        assert_eq!(get(&blob_url(tree, "png", &workspace), None).status(), 404);
        assert_eq!(
            get(&blob_url("0".repeat(40), "png", &workspace), None).status(),
            404
        );
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn oversized_and_non_image_sides_get_no_url() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let workspace = dunce::canonicalize(&temp.path()).unwrap();
        let huge = repo
            .blob(&vec![1u8; MAX_DIFF_IMAGE_BYTES as usize + 1])
            .unwrap();
        assert!(blob_image_url(&repo, &workspace, Some(huge), "a.png").is_none());
        assert_eq!(
            get(&blob_url(huge, "png", &temp.display()), None).status(),
            413
        );
        let small = repo.blob(b"GIF89a").unwrap();
        assert!(blob_image_url(&repo, &workspace, Some(small), "a.gif").is_some());
        assert!(blob_image_url(&repo, &workspace, Some(small), "a.txt").is_none());
        assert!(blob_image_url(&repo, &workspace, Some(Oid::zero()), "a.gif").is_none());
        assert!(blob_image_url(&repo, &workspace, None, "a.gif").is_none());
        let empty = repo.blob(b"").unwrap();
        assert!(blob_image_url(&repo, &workspace, Some(empty), "a.gif").is_none());

        // A symlink is diffed as its target path, never followed for an image.
        write_bytes(&repo, "real.png", b"\x89PNG");
        #[cfg(unix)]
        {
            let link = temp.path().join("link.png");
            std::os::unix::fs::symlink(temp.path().join("real.png"), &link).unwrap();
            assert!(worktree_image_url(&link, "link.png").is_none());
        }
        assert!(worktree_image_url(&temp.path().join("real.png"), "real.png").is_some());
        assert!(worktree_image_url(&temp.path().join("missing.png"), "missing.png").is_none());
    }

    #[test]
    fn svg_blobs_cannot_run_as_documents() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let oid = repo
            .blob(b"<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>")
            .unwrap();
        let response = get(&blob_url(oid, "svg", &temp.display()), None);
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["content-type"], "image/svg+xml");
        let csp = response.headers()["content-security-policy"]
            .to_str()
            .unwrap();
        assert!(
            csp.contains("default-src 'none'") && csp.contains("sandbox"),
            "{csp}"
        );
    }
}
