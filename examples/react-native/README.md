# React Native sample

A two-screen React Native app (`app/`, React Native 0.89, new architecture) and the apollo-run
tests for it (`tests/`). The sign-in screen uses core components with `testID`s. The home screen
has stars made of `Pressable`s with an `accessibilityLabel`, an orange circle that only handles
touches and is hidden from accessibility (only the screenshot shows it), and a `FlatList`.
See [docs/flutter-and-react-native.md](../../docs/flutter-and-react-native.md) for what this shows.

Build release builds: they carry the JavaScript bundle, so no Metro server is needed.

```bash
cd examples/react-native/app
npm install
(cd android && ./gradlew assembleRelease)                       # Android
(cd ios && pod install && xcodebuild -workspace ApolloRnSample.xcworkspace -scheme ApolloRnSample \
  -configuration Release -sdk iphonesimulator -derivedDataPath build)   # iOS simulator (macOS)
cd ..
apollo-run run --platform android      # installs app_file from env/dev.yaml, then runs tests/
apollo-run run --platform ios
```

The app id is `app.apollo.rnsample` on both platforms.
