// A small app for checking apollo-run against React Native: plain core
// components with testIDs, plus views that only handle touches and expose
// nothing to accessibility (the closest React Native gets to a canvas).
import React, { useState } from 'react';
import {
  FlatList,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

type Screen = { name: 'signIn' } | { name: 'home'; email: string };

export default function App(): React.JSX.Element {
  const [screen, setScreen] = useState<Screen>({ name: 'signIn' });
  return (
    <SafeAreaProvider>
      <SafeAreaView style={styles.root}>
        {screen.name === 'signIn' ? (
          <SignIn onSignedIn={email => setScreen({ name: 'home', email })} />
        ) : (
          <Home
            email={screen.email}
            onSignOut={() => setScreen({ name: 'signIn' })}
          />
        )}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

function SignIn({ onSignedIn }: { onSignedIn: (email: string) => void }) {
  const [email, setEmail] = useState('');
  const [remember, setRemember] = useState(false);
  const [status, setStatus] = useState('Not signed in');
  return (
    <View style={styles.page}>
      <Text style={styles.title} accessibilityRole="header">
        Sign in
      </Text>
      <TextInput
        testID="email"
        style={styles.input}
        placeholder="Email"
        autoCapitalize="none"
        keyboardType="email-address"
        value={email}
        onChangeText={setEmail}
      />
      <View style={styles.row}>
        <Text>Remember me</Text>
        <Switch
          testID="remember"
          accessibilityLabel="Remember me"
          value={remember}
          onValueChange={setRemember}
        />
      </View>
      <Pressable
        testID="sign_in"
        accessibilityRole="button"
        style={styles.button}
        onPress={() =>
          email.trim() ? onSignedIn(email.trim()) : setStatus('Enter an email')
        }
      >
        <Text style={styles.buttonText}>Sign in</Text>
      </Pressable>
      <Text testID="status">{status}</Text>
    </View>
  );
}

function Home({ email, onSignOut }: { email: string; onSignOut: () => void }) {
  const [rating, setRating] = useState(0);
  const [taps, setTaps] = useState(0);
  return (
    <FlatList
      contentContainerStyle={styles.page}
      data={Array.from({ length: 15 }, (_, i) => `Message ${i + 1}`)}
      keyExtractor={item => item}
      ListHeaderComponent={
        <View>
          <Text style={styles.title}>Welcome, {email}</Text>
          <Text>Rate us (accessible stars)</Text>
          <View style={styles.row}>
            {[1, 2, 3, 4, 5].map(i => (
              <Pressable
                key={i}
                accessibilityRole="button"
                accessibilityLabel={`Star ${i}`}
                accessibilityState={{ selected: i <= rating }}
                onPress={() => setRating(i)}
              >
                <Text style={[styles.star, i <= rating && styles.starOn]}>
                  ★
                </Text>
              </Pressable>
            ))}
          </View>
          <Text>Rating: {rating}</Text>
          <Text style={styles.gap}>
            Tap the orange circle (no accessibility)
          </Text>
          {/* Touch handling only: no role, label or text, so only the screenshot shows it. */}
          <View
            importantForAccessibility="no-hide-descendants"
            accessibilityElementsHidden
            style={styles.circle}
            onStartShouldSetResponder={() => true}
            onResponderRelease={() => setTaps(t => t + 1)}
          />
          <Text>Circle taps: {taps}</Text>
          <Pressable
            accessibilityRole="button"
            style={styles.button}
            onPress={onSignOut}
          >
            <Text style={styles.buttonText}>Sign out</Text>
          </Pressable>
        </View>
      }
      renderItem={({ item }) => (
        <Pressable style={styles.item}>
          <Text>{item}</Text>
        </Pressable>
      )}
    />
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#fff' },
  page: { padding: 16, gap: 12 },
  title: { fontSize: 22, fontWeight: '600', marginBottom: 8 },
  input: { borderWidth: 1, borderColor: '#999', borderRadius: 6, padding: 10 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  button: {
    backgroundColor: '#3949ab',
    padding: 12,
    borderRadius: 6,
    alignItems: 'center',
    marginVertical: 8,
  },
  buttonText: { color: '#fff', fontWeight: '600' },
  star: { fontSize: 36, color: '#bbb' },
  starOn: { color: '#ffb300' },
  gap: { marginTop: 16 },
  circle: {
    width: 120,
    height: 120,
    borderRadius: 60,
    backgroundColor: '#ff5722',
    alignSelf: 'center',
    marginVertical: 8,
  },
  item: {
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: '#ccc',
  },
});
