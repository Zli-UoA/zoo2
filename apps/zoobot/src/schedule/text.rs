//! 入力の正規化と、数の読み取り。
//!
//! 正規化は 1 文字を 1 文字へ写すだけにする（全角英数・記号を半角に、全角空白などを空白に、英字を小文字に）。
//! 文字の数が変わらないので、正規化した位置から元の文字列の位置へ戻せる（残りの本文は元の表記のまま返す）。

/// 正規化した文字列と、各文字の元の文字列でのバイト位置。
pub(super) struct Text {
    chars: Vec<char>,
    /// `offsets[i]` は `chars[i]` の元のバイト位置。末尾に元の長さを足すので、要素数は `chars.len() + 1`。
    offsets: Vec<usize>,
}

/// 読み取った数。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Num {
    pub value: u32,
    pub end: usize,
    /// 漢数字で書かれていたか（「一時的」「一日中」などの語と区別するのに使う）。
    pub kanji: bool,
    /// 算用数字の桁数（漢数字なら 0）。
    pub digits: usize,
}

impl Text {
    pub fn new(input: &str) -> Self {
        let mut chars = Vec::with_capacity(input.len());
        let mut offsets = Vec::with_capacity(input.len() + 1);
        for (offset, c) in input.char_indices() {
            chars.push(normalize_char(c));
            offsets.push(offset);
        }
        offsets.push(input.len());
        Self { chars, offsets }
    }

    pub fn len(&self) -> usize {
        self.chars.len()
    }

    pub fn at(&self, i: usize) -> Option<char> {
        self.chars.get(i).copied()
    }

    /// 元の文字列で、正規化した位置 `from..to` に当たる部分。
    pub fn original<'a>(&self, input: &'a str, from: usize, to: usize) -> &'a str {
        &input[self.offsets[from]..self.offsets[to]]
    }

    /// `i` から `pat`（正規化済みの表記）が続くなら、その終わりの位置。
    ///
    /// `pat` の中の空白は、1 つ以上の空白に一致する（「next  week」も「next week」として読む）。
    pub fn lit(&self, i: usize, pat: &str) -> Option<usize> {
        let mut j = i;
        for p in pat.chars() {
            if self.at(j)? != p {
                return None;
            }
            j += 1;
            if p == ' ' {
                j = self.skip_ws(j);
            }
        }
        Some(j)
    }

    /// 位置 `end` で終わる `pat` があれば、その始まりの位置（`lit` を後ろから読むもの）。英字で始まる `pat` は、
    /// 始まりが英単語の始まりのときだけ一致とする（「goto」の「to」は違う）。
    pub fn lit_back(&self, end: usize, pat: &str) -> Option<usize> {
        let mut j = end;
        for p in pat.chars().rev() {
            if p == ' ' {
                if j == 0 || self.at(j - 1) != Some(' ') {
                    return None;
                }
                while j > 0 && self.at(j - 1) == Some(' ') {
                    j -= 1;
                }
                continue;
            }
            if j == 0 || self.at(j - 1) != Some(p) {
                return None;
            }
            j -= 1;
        }
        let alpha = pat.chars().next().is_some_and(|c| c.is_ascii_alphabetic());
        (!alpha || self.is_word_start(j)).then_some(j)
    }

    /// `pats` のうち、`i` から続く最も長いものの終わりの位置。
    pub fn lit_any(&self, i: usize, pats: &[&str]) -> Option<usize> {
        pats.iter().filter_map(|p| self.lit(i, p)).max()
    }

    /// 英単語として `pats` のどれかが続くなら、その終わりの位置（直後が英数字なら一致としない）。
    pub fn word_any(&self, i: usize, pats: &[&str]) -> Option<usize> {
        pats.iter()
            .filter_map(|p| self.lit(i, p))
            .filter(|&end| self.is_word_end(end))
            .max()
    }

    /// `i` が英単語の終わりか（直後が英数字でない）。
    pub fn is_word_end(&self, i: usize) -> bool {
        !self.at(i).is_some_and(|c| c.is_ascii_alphanumeric())
    }

    /// `i` が英単語・数の始まりになれるか（直前が英数字でない）。
    pub fn is_word_start(&self, i: usize) -> bool {
        i == 0 || !self.chars[i - 1].is_ascii_alphanumeric()
    }

    /// 空白を飛ばした位置。
    pub fn skip_ws(&self, mut i: usize) -> usize {
        while self.at(i) == Some(' ') {
            i += 1;
        }
        i
    }

    /// 少なくとも 1 つの空白を飛ばした位置。
    pub fn ws1(&self, i: usize) -> Option<usize> {
        let j = self.skip_ws(i);
        (j > i).then_some(j)
    }

    /// 算用数字（最大 9 桁）。
    pub fn digits(&self, i: usize) -> Option<Num> {
        if i > 0 && self.chars[i - 1].is_ascii_digit() {
            return None;
        }
        let mut j = i;
        let mut value: u32 = 0;
        while let Some(d) = self.at(j).and_then(|c| c.to_digit(10)) {
            if j - i >= 9 {
                return None;
            }
            value = value * 10 + d;
            j += 1;
        }
        (j > i).then_some(Num {
            value,
            end: j,
            kanji: false,
            digits: j - i,
        })
    }

    /// 漢数字。「三」「十五」「二十四」「百」のような位取りと、「二〇二六」のような 1 桁ずつの並びを読む。
    pub fn kanji_number(&self, i: usize) -> Option<Num> {
        if i > 0 && kanji_digit(self.chars[i - 1]).is_some() {
            return None;
        }
        let mut j = i;
        while self.at(j).and_then(kanji_digit).is_some() {
            j += 1;
        }
        if j == i || j - i > 8 {
            return None;
        }
        let seq: Vec<KanjiDigit> = self.chars[i..j]
            .iter()
            .filter_map(|&c| kanji_digit(c))
            .collect();
        let value = if seq.iter().any(|d| matches!(d, KanjiDigit::Unit(_))) {
            positional(&seq)?
        } else {
            seq.iter().try_fold(0u32, |acc, d| match d {
                KanjiDigit::Digit(n) => acc.checked_mul(10)?.checked_add(*n),
                KanjiDigit::Unit(_) => None,
            })?
        };
        Some(Num {
            value,
            end: j,
            kanji: true,
            digits: 0,
        })
    }

    /// 算用数字か漢数字。
    pub fn number(&self, i: usize) -> Option<Num> {
        self.digits(i).or_else(|| self.kanji_number(i))
    }
}

#[derive(Clone, Copy)]
enum KanjiDigit {
    Digit(u32),
    Unit(u32),
}

fn kanji_digit(c: char) -> Option<KanjiDigit> {
    let d = match c {
        '〇' | '零' => 0,
        '一' => 1,
        '二' => 2,
        '三' => 3,
        '四' => 4,
        '五' => 5,
        '六' => 6,
        '七' => 7,
        '八' => 8,
        '九' => 9,
        '十' => return Some(KanjiDigit::Unit(10)),
        '百' => return Some(KanjiDigit::Unit(100)),
        '千' => return Some(KanjiDigit::Unit(1000)),
        _ => return None,
    };
    Some(KanjiDigit::Digit(d))
}

/// 「二十四」「百五」などの位取り。位は大きい順に 1 回ずつ、各位の前の数字は 1 つだけ許す。
fn positional(seq: &[KanjiDigit]) -> Option<u32> {
    let mut total = 0u32;
    let mut pending: Option<u32> = None;
    let mut last_unit = u32::MAX;
    for d in seq {
        match *d {
            KanjiDigit::Digit(n) => {
                if pending.is_some() {
                    return None;
                }
                pending = Some(n);
            }
            KanjiDigit::Unit(u) => {
                if u >= last_unit {
                    return None;
                }
                last_unit = u;
                let k = pending.take().unwrap_or(1);
                if k == 0 {
                    return None;
                }
                total += k * u;
            }
        }
    }
    Some(total + pending.unwrap_or(0))
}

fn normalize_char(c: char) -> char {
    let c = match c {
        // 全角の ASCII（！〜～）を半角へ。
        '\u{FF01}'..='\u{FF5E}' => char::from_u32(c as u32 - 0xFEE0).unwrap_or(c),
        '\u{3000}' => ' ',
        '〜' => '~',
        c if c.is_whitespace() => ' ',
        c => c,
    };
    c.to_ascii_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn num(s: &str) -> Option<u32> {
        let t = Text::new(s);
        t.number(0).filter(|n| n.end == t.len()).map(|n| n.value)
    }

    #[test]
    fn reads_numbers() {
        for (s, v) in [
            ("0", Some(0)),
            ("9", Some(9)),
            ("15", Some(15)),
            ("２０２６", Some(2026)),
            ("一", Some(1)),
            ("十", Some(10)),
            ("十五", Some(15)),
            ("二十", Some(20)),
            ("二十四", Some(24)),
            ("三十一", Some(31)),
            ("百", Some(100)),
            ("百二十", Some(120)),
            ("二〇二六", Some(2026)),
            ("一二", Some(12)),
            ("十十", None),
            ("二三十", None),
            ("〇十", None),
            ("1234567890", None),
        ] {
            assert_eq!(num(s), v, "{s}");
        }
    }

    #[test]
    fn keeps_original_offsets() {
        let input = "明日　９時に資料";
        let t = Text::new(input);
        assert_eq!(t.at(2), Some(' '));
        assert_eq!(t.at(3), Some('9'));
        assert_eq!(t.original(input, 6, t.len()), "資料");
        assert_eq!(t.original(input, 3, 5), "９時");
    }

    #[test]
    fn lowercases_ascii_and_fullwidth() {
        let t = Text::new("ＩＮ 5 Min");
        assert_eq!(t.lit(0, "in 5 min"), Some(8));
    }
}
