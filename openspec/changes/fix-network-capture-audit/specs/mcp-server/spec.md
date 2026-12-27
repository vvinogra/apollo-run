# Spec Delta

## ADDED Requirements

### Requirement: Host capture on Android records plain HTTP
On Android, a captured host session SHALL NOT decrypt TLS: the app's HTTPS SHALL work as without capture, `get_network_requests` SHALL list plain HTTP requests and say which servers' TLS connections passed through unrecorded, and `set_network_faults` SHALL refuse a rule for an `https://` URL, which could never apply.

#### Scenario: HTTPS in a captured session
- **WHEN** the app of a captured Android session calls `https://api.example.com/me`
- **THEN** the call succeeds, it is not listed, and get_network_requests warns that 1 connection to api.example.com:443 passed through uncaptured

#### Scenario: A rule for HTTPS
- **WHEN** set_network_faults gets a rule matching `https://api.example.com/checkout` in an Android session
- **THEN** the rule is refused and the refusal says HTTPS is not captured on Android
