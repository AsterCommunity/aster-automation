//! Fixture for the message-classification guard.

pub fn is_rate_limited(error: &std::io::Error) -> bool {
    // aster-allow(message-classification): fixture for the exemption marker
    error.to_string().contains("429")
}

#[cfg(test)]
mod tests {
    #[test]
    fn reports_the_status() {
        let error = std::io::Error::other("HTTP 429");
        assert!(error.to_string().contains("429"));
    }
}
