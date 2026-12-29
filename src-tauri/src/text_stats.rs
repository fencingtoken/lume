//! Bounded line statistics for diffs (Git diffs and arbitrary file compare).
//!
//! The same trimmed-LCS pass the renderer used to run on its UI thread, now on
//! the blocking pool. Common leading and trailing lines are removed first; the
//! remaining middle is capped at 4,000,000 table cells, above which the middle
//! is reported as a full rewrite. The cap keeps pathological files from
//! stalling the command.

use serde::Serialize;

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct LineStats {
    pub additions: u32,
    pub deletions: u32,
}

/// Count added and removed lines between two texts.
pub fn line_stats(original: &str, modified: &str) -> LineStats {
    let normalized_a;
    let normalized_b;
    let a: Vec<&str> = if original.is_empty() {
        Vec::new()
    } else if original.contains('\r') {
        normalized_a = original.replace("\r\n", "\n").replace('\r', "\n");
        normalized_a.split('\n').collect()
    } else {
        original.split('\n').collect()
    };
    let b: Vec<&str> = if modified.is_empty() {
        Vec::new()
    } else if modified.contains('\r') {
        normalized_b = modified.replace("\r\n", "\n").replace('\r', "\n");
        normalized_b.split('\n').collect()
    } else {
        modified.split('\n').collect()
    };

    let mut start = 0usize;
    while start < a.len() && start < b.len() && a[start] == b[start] {
        start += 1;
    }
    let mut end_a = a.len();
    let mut end_b = b.len();
    while end_a > start && end_b > start && a[end_a - 1] == b[end_b - 1] {
        end_a -= 1;
        end_b -= 1;
    }
    let middle_a = &a[start..end_a];
    let middle_b = &b[start..end_b];
    if middle_a.is_empty() {
        return LineStats {
            additions: to_u32(middle_b.len()),
            deletions: 0,
        };
    }
    if middle_b.is_empty() {
        return LineStats {
            additions: 0,
            deletions: to_u32(middle_a.len()),
        };
    }
    if middle_a.len().saturating_mul(middle_b.len()) > 4_000_000 {
        return LineStats {
            additions: to_u32(middle_b.len()),
            deletions: to_u32(middle_a.len()),
        };
    }

    let width = middle_b.len();
    let mut previous = vec![0u32; width + 1];
    let mut current = vec![0u32; width + 1];
    for line in middle_a {
        for j in 1..=width {
            current[j] = if *line == middle_b[j - 1] {
                previous[j - 1] + 1
            } else {
                previous[j].max(current[j - 1])
            };
        }
        std::mem::swap(&mut previous, &mut current);
        current[0] = 0;
    }
    let common = previous[width] as usize;
    LineStats {
        additions: to_u32(middle_b.len() - common),
        deletions: to_u32(middle_a.len() - common),
    }
}

fn to_u32(value: usize) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}

#[cfg(test)]
mod tests {
    use super::line_stats;
    use super::LineStats;

    fn stats(original: &str, modified: &str) -> (u32, u32) {
        let LineStats {
            additions,
            deletions,
        } = line_stats(original, modified);
        (additions, deletions)
    }

    #[test]
    fn counts_an_lcs_edit_script() {
        assert_eq!(stats("a\nb\nc", "a\nx\nc"), (1, 1));
        assert_eq!(stats("", "a\nb"), (2, 0));
        assert_eq!(stats("a\r\nb", "a\nb"), (0, 0));
        assert_eq!(stats("a\nb\nc\nd", "b\nc\nd\na"), (1, 1));
        assert_eq!(stats("", ""), (0, 0));
        assert_eq!(stats("same\n", "same\n"), (0, 0));
    }

    #[test]
    fn counts_added_and_deleted_files_and_crlf() {
        assert_eq!(stats("", "one\ntwo\n"), (3, 0));
        assert_eq!(stats("one\ntwo\n", ""), (0, 3));
        assert_eq!(stats("a\r\nb\r\nc\r\n", "a\nb\nx\n"), (1, 1));
    }

    #[test]
    fn large_rewrites_fall_back_to_full_counts() {
        let original: String = (0..2001).map(|i| format!("old-{i}\n")).collect();
        let modified: String = (0..2000).map(|i| format!("new-{i}\n")).collect();
        // The trailing empty lines are shared and trimmed; the middle product
        // exceeds 4,000,000 cells, so every middle line is counted.
        assert_eq!(stats(&original, &modified), (2000, 2001));
    }
}
