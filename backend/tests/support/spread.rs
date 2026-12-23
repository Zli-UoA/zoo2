//! Ids spread over the whole `users` table, whatever P is.
//!
//! `n * 37 % users` (n = 1..=P) only reaches the first 37*P ids: 12% of a 3m table at P=10,000.
//! The stride here is near the golden ratio of `users` (a Weyl sequence: every prefix of the n is
//! spread evenly) and coprime with it (so the ids of n = 1..=users are distinct).

fn gcd(a: i64, b: i64) -> i64 {
    if b == 0 { a } else { gcd(b, a % b) }
}

/// The stride `k` of the position `1 + n * k % users`.
pub fn stride(users: i32) -> i64 {
    let users = i64::from(users);
    let mut stride = (users as f64 * 0.618_033_988_749_895) as i64;
    while gcd(stride, users) != 1 {
        stride += 1;
    }
    stride
}
