use std::collections::HashMap;
use std::time::{Duration, Instant};

/// Matches the UI's image fetch timeout, after which it asks again.
const FETCH_STALE_AFTER: Duration = Duration::from_secs(30);

struct PendingImageFetch {
    forwarded_id: String,
    route: Option<String>,
    forwarded_at: Instant,
    request_ids: Vec<String>,
}

/// Image fetches the companion has not answered yet, keyed by URL so repeated
/// requests share one Bluetooth transfer.
#[derive(Default)]
pub(super) struct PendingImageFetches {
    by_url: HashMap<String, PendingImageFetch>,
}

impl PendingImageFetches {
    /// Registers a request and returns whether it must be forwarded to the companion.
    pub(super) fn register(
        &mut self,
        url: &str,
        request_id: &str,
        route: Option<&str>,
        now: Instant,
    ) -> bool {
        let Some(pending) = self.by_url.get_mut(url) else {
            self.by_url.insert(
                url.to_string(),
                PendingImageFetch {
                    forwarded_id: request_id.to_string(),
                    route: route.map(str::to_string),
                    forwarded_at: now,
                    request_ids: vec![request_id.to_string()],
                },
            );
            return true;
        };

        pending.request_ids.push(request_id.to_string());
        if pending.route.as_deref() == route
            && now.duration_since(pending.forwarded_at) < FETCH_STALE_AFTER
        {
            return false;
        }

        pending.forwarded_id = request_id.to_string();
        pending.route = route.map(str::to_string);
        pending.forwarded_at = now;
        true
    }

    /// Returns every request a result for `url` answers, including `request_id`.
    pub(super) fn complete(&mut self, url: &str, request_id: &str) -> Vec<String> {
        let request_ids = self
            .by_url
            .remove(url)
            .map(|pending| pending.request_ids)
            .unwrap_or_default();
        Self::including(request_ids, request_id)
    }

    /// Returns every request that fails with `request_id`. A superseded request
    /// fails alone because its replacement is still in flight.
    pub(super) fn fail(&mut self, request_id: &str) -> Vec<String> {
        let url = self
            .by_url
            .iter()
            .find(|(_, pending)| pending.forwarded_id == request_id)
            .map(|(url, _)| url.clone());
        match url {
            Some(url) => self.complete(&url, request_id),
            None => vec![request_id.to_string()],
        }
    }

    pub(super) fn fail_route(&mut self, route: &str) -> Vec<String> {
        let mut failed = Vec::new();
        self.by_url.retain(|_, pending| {
            if pending.route.as_deref() != Some(route) {
                return true;
            }
            failed.append(&mut pending.request_ids);
            false
        });
        failed
    }

    fn including(mut request_ids: Vec<String>, request_id: &str) -> Vec<String> {
        if !request_ids.iter().any(|id| id == request_id) {
            request_ids.push(request_id.to_string());
        }
        request_ids
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const URL: &str = "https://i.scdn.co/image/cover";
    const ROUTE: Option<&str> = Some("iap2:phone");

    #[test]
    fn repeated_requests_share_one_transfer() {
        let mut fetches = PendingImageFetches::default();
        let now = Instant::now();

        assert!(fetches.register(URL, "first", ROUTE, now));
        assert!(!fetches.register(URL, "second", ROUTE, now));
        assert!(fetches.register("https://i.scdn.co/image/other", "other", ROUTE, now));

        assert_eq!(fetches.complete(URL, "first"), ["first", "second"]);
        assert!(fetches.register(URL, "third", ROUTE, now));
    }

    #[test]
    fn stale_or_rerouted_fetch_is_forwarded_again_and_keeps_its_waiters() {
        let mut fetches = PendingImageFetches::default();
        let now = Instant::now();

        assert!(fetches.register(URL, "first", ROUTE, now));
        assert!(fetches.register(URL, "second", ROUTE, now + FETCH_STALE_AFTER));
        assert!(!fetches.register(URL, "third", ROUTE, now + FETCH_STALE_AFTER));
        assert!(fetches.register(URL, "fourth", Some("spp:phone"), now + FETCH_STALE_AFTER));

        assert_eq!(fetches.fail("first"), ["first"]);
        assert_eq!(
            fetches.complete(URL, "fourth"),
            ["first", "second", "third", "fourth"]
        );
    }

    #[test]
    fn failures_release_only_the_affected_fetches() {
        let mut fetches = PendingImageFetches::default();
        let now = Instant::now();
        fetches.register(URL, "first", ROUTE, now);
        fetches.register(URL, "second", ROUTE, now);
        fetches.register("other", "third", Some("spp:phone"), now);

        assert_eq!(fetches.fail_route("iap2:phone"), ["first", "second"]);
        assert!(fetches.register(URL, "fourth", ROUTE, now));
        assert_eq!(fetches.fail("fourth"), ["fourth"]);
        assert!(!fetches.register("other", "fifth", Some("spp:phone"), now));
    }

    #[test]
    fn late_result_without_a_pending_fetch_still_answers_its_request() {
        let mut fetches = PendingImageFetches::default();
        assert_eq!(fetches.complete(URL, "late"), ["late"]);
    }
}
