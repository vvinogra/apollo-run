# Flutter sample

A two-screen Flutter app (`app/`) and the apollo-run tests for it (`tests/`). The sign-in screen
uses plain Material widgets, with `Semantics(identifier:)` ids on some of them. The home screen
has stars painted with `CustomPaint` that carry semantics, an orange circle painted with no
semantics at all (only the screenshot shows it), and a long list.
See [docs/flutter-and-react-native.md](../../docs/flutter-and-react-native.md) for what this shows.

```bash
cd examples/flutter/app
flutter build apk --debug              # Android
flutter build ios --simulator          # iOS simulator (macOS)
cd ..
apollo-run run --platform android      # installs app_file from env/dev.yaml, then runs tests/
apollo-run run --platform ios
```

App ids: `app.apollo.apollo_flutter_sample` (Android) and `app.apollo.apolloFlutterSample` (iOS).
