/// 同じ投稿への別の編集は独立した操作。投稿の永続 ID は版をまたいで変えない。
#[derive(Clone, Copy, Debug, Hash, Eq, PartialEq)]
pub struct Revision<'a> {
    pub team: &'a str,
    pub conversation: &'a str,
    pub ts: &'a str,
    pub revision: &'a str,
}

/// 同じページの再送をまとめる。入力順を維持し、親を返信より先に確定する。
pub fn batch<'a, T: Clone + 'a>(
    items: impl IntoIterator<Item = &'a T>,
    key: impl Fn(&'a T) -> Revision<'a>,
    merge: impl Fn(&mut T, &[&T]),
) -> Vec<T> {
    let mut seen = std::collections::HashMap::new();
    let mut result = Vec::new();
    for item in items {
        let index = *seen.entry(key(item)).or_insert(result.len());
        if index == result.len() {
            result.push((item.clone(), Vec::new()));
        } else {
            result[index].1.push(item);
        }
    }
    result
        .into_iter()
        .map(|(mut first, rest)| {
            if !rest.is_empty() {
                merge(&mut first, &rest);
            }
            first
        })
        .collect()
}

#[test]
fn retries_keep_distinct_edits() {
    let first = Revision {
        team: "T",
        conversation: "C",
        ts: "1",
        revision: "1",
    };
    let edit = Revision {
        revision: "2",
        ..first
    };
    let rows = [first, first, edit, edit];
    assert_eq!(batch(&rows, |r| *r, |_, _| {}), [first, edit]);
}
