# Spec Delta

## ADDED Requirements

### Requirement: Host capture on Android records plain HTTP
On Android, a captured host session SHALL NOT decrypt TLS: the app's HTTPS SHALL work as without capture, `get_network_requests` SHALL list plain HTTP requests and, like `export_bug_report`, say which servers' TLS connections passed through unrecorded. What could never match an unrecorded request SHALL be refused: a `set_network_faults` rule for an `https://` URL or for a server reached over TLS only, and a `wait_for_condition` for an `https://` request.

#### Scenario: HTTPS in a captured session
- **WHEN** the app of a captured Android session calls `https://api.example.com/me`
- **THEN** the call succeeds, it is not listed, and get_network_requests warns that 1 connection to api.example.com:443 passed through uncaptured

#### Scenario: A rule for HTTPS
- **WHEN** set_network_faults gets a rule matching `https://api.example.com/checkout` in an Android session
- **THEN** the rule is refused and the refusal says HTTPS is not captured on Android

#### Scenario: A rule without a scheme for an HTTPS server
- **WHEN** the app has reached `api.example.com` over TLS only and set_network_faults gets a rule matching `api.example.com/checkout`
- **THEN** the rule is refused, and the same rule with `http://` is taken

#### Scenario: A bug report of a session with HTTPS traffic
- **WHEN** export_bug_report is called after the app made TLS connections in a captured Android session
- **THEN** its failed requests say which servers were not captured

#### Scenario: Waiting for an HTTPS request
- **WHEN** wait_for_condition waits for the request `https://api.example.com/me` in a captured Android session
- **THEN** it is refused at once instead of timing out
