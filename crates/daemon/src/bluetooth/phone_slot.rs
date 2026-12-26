use bluer::Address;
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};
use tokio_util::sync::{CancellationToken, DropGuard};

/// Covers both iAP2 dial timeouts plus the Android wake that follows them.
pub(super) const PHONE_SWITCH_GRANT_TTL: Duration = Duration::from_secs(45);

/// How long after a successful pairing an iAP2 connection still counts as
/// part of the setup flow, warranting an immediate foreground app launch.
pub(super) const FRESH_PAIR_WINDOW: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Copy)]
pub(super) struct DeviceGrant {
    pub(super) address: Address,
    pub(super) expires_at: Instant,
}

impl DeviceGrant {
    pub(super) fn covers(&self, address: Address, now: Instant) -> bool {
        self.address == address && self.expires_at > now
    }
}

pub(super) struct FreshPairTransport {
    pub(super) addresses: [Address; 2],
    paired_at: Instant,
    pub(super) established: bool,
    _cancel: DropGuard,
}

#[derive(Default)]
pub(super) struct PhoneSlot {
    switch_grant: Option<DeviceGrant>,
    pub(super) disconnected: HashSet<Address>,
    pub(super) startup_bonds: HashSet<Address>,
    pub(super) fresh_pair: Option<FreshPairTransport>,
}

impl PhoneSlot {
    pub(super) fn observe_pairing(
        &mut self,
        recent: &mut HashMap<Address, Instant>,
        object: Address,
        peer: Address,
        paired: bool,
    ) -> Option<CancellationToken> {
        if paired && (self.startup_bonds.contains(&object) || self.startup_bonds.contains(&peer)) {
            return None;
        }
        if !paired {
            self.cancel_fresh_pair(object);
            self.cancel_fresh_pair(peer);
            self.startup_bonds.remove(&object);
            self.startup_bonds.remove(&peer);
            self.disconnected.remove(&object);
            self.disconnected.remove(&peer);
        }
        let paired_at = recent.get(&object).copied().unwrap_or_else(Instant::now);
        if !update_recent_pairing(recent, object, peer, paired, paired_at) {
            if let Some(pair) = self
                .fresh_pair
                .as_mut()
                .filter(|pair| pair.addresses[0] == object)
            {
                pair.addresses[1] = peer;
            }
            return None;
        }
        self.select_peer(peer);
        self.disconnected.remove(&peer);
        let cancel = CancellationToken::new();
        self.fresh_pair = Some(FreshPairTransport {
            addresses: [object, peer],
            paired_at,
            established: false,
            _cancel: cancel.clone().drop_guard(),
        });
        Some(cancel)
    }

    pub(super) fn cancel_fresh_pair(&mut self, address: Address) {
        self.fresh_pair
            .take_if(|pair| pair.addresses.contains(&address));
    }

    pub(super) fn select_peer(&mut self, address: Address) {
        if let Some(previous) = self
            .fresh_pair
            .take_if(|pair| !pair.addresses.contains(&address))
        {
            self.switch_grant
                .take_if(|grant| previous.addresses.contains(&grant.address));
        }
    }

    pub(super) fn session_started(&mut self, address: Address) {
        self.select_peer(address);
        if let Some(pair) = &mut self.fresh_pair {
            pair.established = true;
        }
        self.switch_grant.take_if(|grant| grant.address == address);
    }

    pub(super) fn can_probe_fresh_mac(
        &self,
        address: Address,
        peers: &[Address],
        attempt: usize,
    ) -> bool {
        self.fresh_pair
            .as_ref()
            .is_some_and(|pair| !pair.established && pair.addresses.contains(&address))
            && !peers.contains(&address)
            && (attempt == 0 || peers.is_empty())
    }

    pub(super) fn disconnect(&mut self, address: Address) {
        self.cancel_fresh_pair(address);
        self.switch_grant.take_if(|grant| grant.address == address);
        self.disconnected.insert(address);
    }

    pub(super) fn pick(&mut self, address: Address, switching: bool) {
        self.select_peer(address);
        self.disconnected.remove(&address);
        if switching {
            self.switch_grant = Some(DeviceGrant {
                address,
                expires_at: Instant::now() + PHONE_SWITCH_GRANT_TTL,
            });
        }
    }

    pub(super) fn must_yield(
        &self,
        address: Address,
        peers: &[Address],
        paired_at: Option<Instant>,
    ) -> bool {
        let paired_at = paired_at.filter(|at| {
            self.fresh_pair
                .as_ref()
                .is_some_and(|pair| pair.paired_at == *at)
        });
        self.disconnected.contains(&address)
            || must_yield_to_connected_device(
                address,
                peers,
                paired_at,
                self.switch_grant,
                Instant::now(),
            )
    }
}

/// Only one device may be connected at a time. The connected one wins unless the
/// user just paired the newcomer or picked it on the Car Thing.
pub(super) fn must_yield_to_connected_device(
    address: Address,
    connected_peers: &[Address],
    paired_at: Option<Instant>,
    switch_grant: Option<DeviceGrant>,
    now: Instant,
) -> bool {
    let freshly_paired =
        paired_at.is_some_and(|at| now.saturating_duration_since(at) < FRESH_PAIR_WINDOW);
    let picked = switch_grant.is_some_and(|grant| grant.covers(address, now));
    !freshly_paired && !picked && connected_peers.iter().any(|peer| *peer != address)
}

fn update_recent_pairing(
    recent_pairings: &mut HashMap<Address, Instant>,
    object_address: Address,
    canonical_address: Address,
    paired: bool,
    changed_at: Instant,
) -> bool {
    if paired && recent_pairings.contains_key(&canonical_address) {
        promote_recent_pairing(recent_pairings, object_address, canonical_address);
        return false;
    }
    let was_paired = recent_pairings.contains_key(&object_address)
        || recent_pairings.contains_key(&canonical_address);
    recent_pairings.remove(&object_address);
    recent_pairings.remove(&canonical_address);
    if paired {
        recent_pairings.insert(canonical_address, changed_at);
    }
    paired && !was_paired
}

pub(super) fn promote_recent_pairing(
    recent_pairings: &mut HashMap<Address, Instant>,
    old_address: Address,
    canonical_address: Address,
) {
    if old_address == canonical_address {
        return;
    }
    let Some(old_timestamp) = recent_pairings.remove(&old_address) else {
        return;
    };
    recent_pairings
        .entry(canonical_address)
        .and_modify(|timestamp| *timestamp = (*timestamp).max(old_timestamp))
        .or_insert(old_timestamp);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn address(value: &str) -> Address {
        value.parse().expect("test address")
    }

    #[test]
    fn fresh_pairing_is_recorded_under_the_canonical_identity() {
        let private = address("61:B7:33:1C:77:95");
        let identity = address("A8:AB:B5:AB:02:ED");
        let paired_at = Instant::now();
        let mut pairings = HashMap::from([(private, paired_at - Duration::from_secs(1))]);

        let _ = update_recent_pairing(&mut pairings, private, identity, true, paired_at);

        assert_eq!(pairings, HashMap::from([(identity, paired_at)]));
    }

    #[test]
    fn unpairing_removes_private_and_canonical_pairing_keys() {
        let private = address("61:B7:33:1C:77:95");
        let identity = address("A8:AB:B5:AB:02:ED");
        let paired_at = Instant::now();
        let mut pairings = HashMap::from([(private, paired_at), (identity, paired_at)]);

        let _ = update_recent_pairing(&mut pairings, private, identity, false, paired_at);

        assert!(pairings.is_empty());
    }

    #[test]
    fn duplicate_paired_snapshots_start_one_transport_recovery() {
        let device = address("50:F2:65:EB:36:E1");
        let paired_at = Instant::now();
        let mut pairings = HashMap::new();

        assert!(update_recent_pairing(
            &mut pairings,
            device,
            device,
            true,
            paired_at
        ));
        assert!(!update_recent_pairing(
            &mut pairings,
            device,
            device,
            true,
            paired_at + Duration::from_millis(1)
        ));
    }

    #[test]
    fn disconnect_overrides_a_pick_and_recent_pairing_until_selected_again() {
        let peer = address("A8:AB:B5:AB:02:ED");
        let private = address("61:B7:33:1C:77:95");
        let other = address("0C:C4:13:31:CB:4D");
        let mut slot = PhoneSlot::default();
        let mut recent = HashMap::new();
        assert!(slot
            .observe_pairing(&mut recent, private, peer, true)
            .is_some());
        slot.pick(peer, true);
        slot.disconnect(peer);
        assert!(slot
            .observe_pairing(&mut recent, private, peer, true)
            .is_none());
        assert!(slot.must_yield(peer, &[], recent.get(&peer).copied()));
        assert!(slot.must_yield(peer, &[other], recent.get(&peer).copied()));
        assert!(!slot.must_yield(other, &[], None));
        slot.pick(peer, false);
        assert!(!slot.must_yield(peer, &[], None));
        assert!(slot.must_yield(peer, &[other], None));
        slot.pick(peer, true);
        assert!(!slot.must_yield(peer, &[other], None));
    }

    #[test]
    fn reappearing_startup_bond_is_not_a_pairing_but_repairing_is() {
        let peer = address("A8:AB:B5:AB:02:ED");
        let private = address("61:B7:33:1C:77:95");
        let other = address("0C:C4:13:31:CB:4D");
        let mut slot = PhoneSlot::default();
        let mut recent = HashMap::new();
        slot.startup_bonds.insert(peer);
        assert!(slot
            .observe_pairing(&mut recent, private, peer, true)
            .is_none());
        assert!(slot.must_yield(peer, &[other], recent.get(&peer).copied()));
        slot.disconnect(peer);
        assert!(slot
            .observe_pairing(&mut recent, private, peer, false)
            .is_none());
        assert!(slot
            .observe_pairing(&mut recent, private, peer, true)
            .is_some());
        assert!(!slot.must_yield(peer, &[other], recent.get(&peer).copied()));
    }

    #[test]
    fn reappearing_bond_does_not_renew_permission_to_replace_another_phone() {
        let iphone = address("A8:AB:B5:AB:02:ED");
        let private = address("61:B7:33:1C:77:95");
        let android = address("0C:C4:13:31:CB:4D");
        let paired_at = Instant::now();
        let now = paired_at + FRESH_PAIR_WINDOW;
        let mut pairings = HashMap::from([(iphone, paired_at)]);

        assert!(!update_recent_pairing(
            &mut pairings,
            private,
            iphone,
            true,
            now
        ));
        assert!(must_yield_to_connected_device(
            iphone,
            &[android],
            pairings.get(&iphone).copied(),
            None,
            now
        ));
    }

    #[test]
    fn connected_device_wins_over_one_that_connects_on_its_own() {
        let iphone = address("A8:AB:B5:AB:02:ED");
        let android = address("0C:C4:13:31:CB:4D");
        let now = Instant::now();
        let yields =
            |peers: &[Address]| must_yield_to_connected_device(android, peers, None, None, now);

        assert!(!yields(&[]));
        assert!(!yields(&[android]));
        assert!(yields(&[iphone]));
        assert!(yields(&[android, iphone]));
    }

    #[test]
    fn picked_or_freshly_paired_device_replaces_the_connected_one() {
        let iphone = address("A8:AB:B5:AB:02:ED");
        let android = address("0C:C4:13:31:CB:4D");
        let now = Instant::now();
        let yields = |paired_at, grant, now| {
            must_yield_to_connected_device(android, &[iphone], paired_at, grant, now)
        };
        let grant_for = |address| {
            Some(DeviceGrant {
                address,
                expires_at: now + PHONE_SWITCH_GRANT_TTL,
            })
        };

        assert!(!yields(None, grant_for(android), now));
        assert!(yields(None, grant_for(iphone), now));
        assert!(yields(
            None,
            grant_for(android),
            now + PHONE_SWITCH_GRANT_TTL
        ));
        assert!(!yields(Some(now), None, now + Duration::from_secs(5)));
        assert!(yields(Some(now), None, now + FRESH_PAIR_WINDOW));
    }

    #[test]
    fn address_promotion_preserves_the_newest_pairing_timestamp() {
        let private = address("61:B7:33:1C:77:95");
        let identity = address("A8:AB:B5:AB:02:ED");
        let older = Instant::now() - Duration::from_secs(2);
        let newer = Instant::now();
        let mut pairings = HashMap::from([(private, newer), (identity, older)]);

        promote_recent_pairing(&mut pairings, private, identity);

        assert_eq!(pairings, HashMap::from([(identity, newer)]));
    }

    #[test]
    fn macos_fresh_pair_retries_yield_to_sessions_and_stop_after_a_callback() {
        let mac = address("02:00:00:00:00:01");
        let phone = address("02:00:00:00:00:02");
        let mut slot = PhoneSlot::default();
        let cancel = slot
            .observe_pairing(&mut HashMap::new(), mac, mac, true)
            .unwrap();

        assert!(slot.can_probe_fresh_mac(mac, &[phone], 0));
        assert!(!slot.can_probe_fresh_mac(mac, &[mac], 0));
        assert!(!slot.can_probe_fresh_mac(mac, &[phone], 1));
        assert!(slot.can_probe_fresh_mac(mac, &[], 4));
        slot.session_started(mac);
        assert!(!cancel.is_cancelled());
        assert!(!slot.can_probe_fresh_mac(mac, &[], 4));
        slot.session_started(phone);
        assert!(cancel.is_cancelled());
    }

    #[test]
    fn a_late_mac_callback_cannot_displace_the_phone_selected_since_pairing() {
        let mac = address("02:00:00:00:00:01");
        let phone = address("02:00:00:00:00:02");
        let mut slot = PhoneSlot::default();
        let mut recent = HashMap::new();
        let cancel = slot.observe_pairing(&mut recent, mac, mac, true).unwrap();
        assert!(!slot.must_yield(mac, &[phone], recent.get(&mac).copied()));
        slot.pick(mac, true);
        slot.pick(phone, false);
        slot.session_started(phone);
        assert!(cancel.is_cancelled());
        assert!(slot.must_yield(mac, &[phone], recent.get(&mac).copied()));
    }

    #[test]
    fn promoting_a_fresh_identity_preserves_its_permission_to_switch() {
        let object = address("02:00:00:00:00:01");
        let identity = address("02:00:00:00:00:02");
        let other = address("02:00:00:00:00:03");
        let mut slot = PhoneSlot::default();
        let mut recent = HashMap::new();
        slot.observe_pairing(&mut recent, object, object, true)
            .unwrap();
        promote_recent_pairing(&mut recent, object, identity);
        assert!(!slot.must_yield(identity, &[other], recent.get(&identity).copied()));
    }

    #[test]
    fn updated_pairing_snapshot_keeps_the_current_private_identity_selected() {
        let object = address("02:00:00:00:00:01");
        let identity = address("02:00:00:00:00:02");
        let other = address("02:00:00:00:00:03");
        let mut slot = PhoneSlot::default();
        let mut recent = HashMap::new();
        let current = slot
            .observe_pairing(&mut recent, object, object, true)
            .unwrap();
        assert!(slot
            .observe_pairing(&mut recent, object, identity, true)
            .is_none());
        assert!(!current.is_cancelled());
        assert!(!slot.must_yield(identity, &[other], recent.get(&identity).copied()));
    }

    #[test]
    fn fresh_pair_transport_cannot_resume_after_disconnect_unpair_or_reselection() {
        let object = address("02:00:00:00:00:01");
        let mac = address("02:00:00:00:00:02");
        let phone = address("02:00:00:00:00:03");
        let mut slot = PhoneSlot::default();
        let mut recent = HashMap::new();
        let first = slot
            .observe_pairing(&mut recent, object, mac, true)
            .unwrap();
        assert!(slot
            .observe_pairing(&mut recent, object, mac, true)
            .is_none());
        slot.disconnect(phone);
        assert!(!first.is_cancelled());
        slot.disconnect(mac);
        slot.pick(mac, false);
        assert!(first.is_cancelled());
        assert!(!slot.can_probe_fresh_mac(mac, &[], 4));

        slot.observe_pairing(&mut recent, object, mac, false);
        let second = slot
            .observe_pairing(&mut recent, object, mac, true)
            .unwrap();
        slot.observe_pairing(&mut recent, object, mac, false);
        let third = slot
            .observe_pairing(&mut recent, object, mac, true)
            .unwrap();
        assert!(second.is_cancelled());
        assert!(!third.is_cancelled());
        slot.pick(phone, false);
        slot.pick(mac, false);
        assert!(third.is_cancelled());
        assert!(!slot.can_probe_fresh_mac(mac, &[], 4));
    }

    #[test]
    fn new_pairing_or_device_removal_retires_only_the_matching_transport() {
        let first = address("02:00:00:00:00:01");
        let object = address("02:00:00:00:00:02");
        let second = address("02:00:00:00:00:03");
        let mut slot = PhoneSlot::default();
        let mut recent = HashMap::new();
        let old = slot
            .observe_pairing(&mut recent, first, first, true)
            .unwrap();
        let current = slot
            .observe_pairing(&mut recent, object, second, true)
            .unwrap();
        assert!(old.is_cancelled());
        slot.cancel_fresh_pair(first);
        assert!(!current.is_cancelled());
        slot.cancel_fresh_pair(object);
        assert!(current.is_cancelled());
    }
}
