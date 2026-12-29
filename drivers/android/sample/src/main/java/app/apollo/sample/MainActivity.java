// Tiny app under test for the on-device CI jobs; see drivers/android/sample/build.gradle.kts.
package app.apollo.sample;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.text.Editable;
import android.text.InputFilter;
import android.text.InputType;
import android.text.Selection;
import android.text.Spanned;
import android.text.TextWatcher;
import android.text.method.DigitsKeyListener;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.accessibility.AccessibilityNodeInfo;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.Switch;
import android.widget.TextView;
import java.net.HttpURLConnection;
import java.net.URL;

import java.util.TreeSet;

/**
 * The main screen, with known widgets. Device tests assert on these exact labels,
 * ids and states, so change them together with
 * packages/devices/src/test/*.device.test.ts.
 */
public class MainActivity extends Activity {
    /** The digits of a phone number as (555) 123-4567, as far as they go. */
    private static String masked(String text) {
        String digits = text.replaceAll("[^0-9]", "");
        if (digits.length() <= 3) return digits.isEmpty() ? "" : "(" + digits;
        if (digits.length() <= 6) return "(" + digits.substring(0, 3) + ") " + digits.substring(3);
        return "(" + digits.substring(0, 3) + ") " + digits.substring(3, 6) + "-" + digits.substring(6);
    }

    /** Launched with draws_keys: the status, which then counts the keys the screen is given. */
    private TextView counted;
    private int keys;

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (counted != null && event.getAction() == KeyEvent.ACTION_DOWN && event.getUnicodeChar() != 0) {
            counted.setText("Keys: " + ++keys);
        }
        return super.dispatchKeyEvent(event);
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        int pad = (int) (24 * getResources().getDisplayMetrics().density);
        root.setPadding(pad, pad * 2, pad, pad);

        TextView title = new TextView(this);
        title.setText("Apollo Sample");
        title.setTextSize(24);

        final EditText email = new EditText(this);
        email.setId(R.id.email);
        email.setHint("Email");
        email.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);

        // Launched with prefilled, the email field already holds "me@", the cursor after it.
        if (getIntent().hasExtra("prefilled")) {
            email.setText("me@");
            email.setSelection(email.length());
        }

        // Launched with password, the email field is a password field: it shows dots.
        if (getIntent().hasExtra("password")) {
            email.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        }

        CheckBox remember = new CheckBox(this);
        remember.setId(R.id.remember);
        remember.setText("Remember me");

        Switch notifications = new Switch(this);
        notifications.setId(R.id.notifications);
        notifications.setText("Notifications");
        notifications.setChecked(true);

        // A plain TextView made clickable: not a Button, but the user can tap it.
        TextView help = new TextView(this);
        help.setId(R.id.help);
        help.setText("Need help?");
        help.setPadding(0, pad / 2, 0, pad / 2);

        // Launched with no_focus, nothing on the screen can take focus, so typed keys go nowhere; with
        // draws_keys, the screen takes them itself, as a game does.
        final boolean drawsKeys = getIntent().hasExtra("draws_keys");
        final boolean noFocus = drawsKeys || getIntent().hasExtra("no_focus");

        // Launched with refuse_a, the email field refuses every typed "a", as android:digits does.
        if (getIntent().hasExtra("refuse_a")) {
            email.setKeyListener(DigitsKeyListener.getInstance("bcdefghijklmnopqrstuvwxyz@."));
        }

        // A field that keeps at most 6 characters: typing more is reported, not silently cut.
        EditText code = new EditText(this);
        code.setId(R.id.code);
        code.setHint("Code");
        code.setInputType(InputType.TYPE_CLASS_TEXT);
        code.setFilters(new InputFilter[] { new InputFilter.LengthFilter(6) });

        final TextView status = new TextView(this);
        status.setId(R.id.status);
        status.setText("Signed out");
        if (drawsKeys) counted = status;

        help.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { status.setText("Help opened"); }
        });

        // Launched with lose_a_key, the email field loses the second key typed into it, as a keyboard
        // that is still connecting does, and says so. A text set all at once is not a key and is kept.
        if (getIntent().hasExtra("lose_a_key")) {
            email.setFilters(new InputFilter[] { new InputFilter() {
                private int keys;

                @Override
                public CharSequence filter(CharSequence source, int start, int end, Spanned dest, int dstart, int dend) {
                    boolean oneMore = (end - start) - (dend - dstart) == 1;
                    if (!oneMore || ++keys != 2) return null;
                    status.setText("A key was lost");
                    return dest.subSequence(dstart, dend);
                }
            } });
        }

        // Launched with digits, the email field takes digits only, whether typed or pasted.
        if (getIntent().hasExtra("digits")) email.setInputType(InputType.TYPE_CLASS_NUMBER);

        // Launched with lose_a_space or lose_a_b, the email field loses the first such character typed into it.
        final String dropped = getIntent().hasExtra("lose_a_space") ? " " : getIntent().hasExtra("lose_a_b") ? "b" : null;
        if (dropped != null) {
            email.setFilters(new InputFilter[] { new InputFilter() {
                private boolean lost;

                @Override
                public CharSequence filter(CharSequence source, int start, int end, Spanned dest, int dstart, int dend) {
                    boolean oneMore = (end - start) - (dend - dstart) == 1;
                    if (lost || !oneMore || !dropped.equals(source.subSequence(end - 1, end).toString())) return null;
                    lost = true;
                    status.setText("A key was lost");
                    return dest.subSequence(dstart, dend);
                }
            } });
        }

        // Launched with deaf, no typed character reaches the email field; with lose_first_try the first
        // 14 (as many as "qa@example.com" has) do not. A text set all at once is kept.
        if (getIntent().hasExtra("deaf") || getIntent().hasExtra("lose_first_try")) {
            final int lose = getIntent().hasExtra("deaf") ? Integer.MAX_VALUE : 14;
            email.setFilters(new InputFilter[] { new InputFilter() {
                private int lost;

                @Override
                public CharSequence filter(CharSequence source, int start, int end, Spanned dest, int dstart, int dend) {
                    boolean oneMore = (end - start) - (dend - dstart) == 1;
                    if (!oneMore || lost >= lose) return null;
                    lost++;
                    status.setText("A key was lost");
                    return dest.subSequence(dstart, dend);
                }
            } });
        }

        // Launched with late_first_try, the first 8 keys typed into the email field show only as the ninth is
        // typed, ahead of it: a first try that arrives after all.
        if (getIntent().hasExtra("late_first_try")) {
            email.setFilters(new InputFilter[] { new InputFilter() {
                private final StringBuilder held = new StringBuilder();
                private int typed;

                @Override
                public CharSequence filter(CharSequence source, int start, int end, Spanned dest, int dstart, int dend) {
                    boolean oneMore = (end - start) - (dend - dstart) == 1;
                    if (!oneMore || ++typed > 9) return null;
                    if (typed == 9) return held.toString() + source.subSequence(start, end);
                    held.append(source.subSequence(end - 1, end));
                    status.setText("A key was held back");
                    return dest.subSequence(dstart, dend);
                }
            } });
        }

        // Launched with auto_submit, the code field takes its 6 characters as the whole code: it says so
        // and empties itself, as a one-time-code field does.
        if (getIntent().hasExtra("auto_submit")) {
            code.addTextChangedListener(new TextWatcher() {
                private int submitted;

                @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) { }
                @Override public void onTextChanged(CharSequence s, int start, int before, int count) { }
                @Override public void afterTextChanged(Editable s) {
                    if (s.length() != 6) return;
                    status.setText("Submitted " + ++submitted);
                    s.clear();
                }
            });
        }

        // Launched with prefix, the email field keeps "+1 " in front: it is put back when it is removed. With
        // mask as well, the digits after it are shown as (555) 123-4567.
        final boolean mask = getIntent().hasExtra("mask");
        if (getIntent().hasExtra("prefix")) {
            email.addTextChangedListener(new TextWatcher() {
                @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) { }
                @Override public void onTextChanged(CharSequence s, int start, int before, int count) { }
                @Override public void afterTextChanged(Editable s) {
                    String text = s.toString();
                    if (!text.startsWith("+1 ")) {
                        s.replace(0, s.length(), "+1 ");
                        Selection.setSelection(s, s.length());
                    } else if (mask) {
                        String shown = "+1 " + masked(text.substring(3));
                        if (shown.equals(text)) return;
                        s.replace(0, s.length(), shown);
                        Selection.setSelection(s, s.length());
                    }
                }
            });
            email.setText("+1 ");
        }

        // Launched with refill, the email field puts "x" back whenever it is emptied, as a field with a default does.
        if (getIntent().hasExtra("refill")) {
            email.addTextChangedListener(new TextWatcher() {
                @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) { }
                @Override public void onTextChanged(CharSequence s, int start, int before, int count) { }
                @Override public void afterTextChanged(Editable s) { if (s.length() == 0) email.setText("x"); }
            });
        }

        // Launched with refuse_set, the email field cannot be set or cleared through accessibility; with
        // no_select, nothing in it can be selected.
        final boolean refuseSet = getIntent().hasExtra("refuse_set");
        final boolean noSelect = getIntent().hasExtra("no_select");
        if (refuseSet || noSelect) {
            email.setAccessibilityDelegate(new View.AccessibilityDelegate() {
                @Override public boolean performAccessibilityAction(View host, int action, Bundle args) {
                    if (refuseSet && action == AccessibilityNodeInfo.ACTION_SET_TEXT) return false;
                    if (noSelect && action == AccessibilityNodeInfo.ACTION_SET_SELECTION) return false;
                    return super.performAccessibilityAction(host, action, args);
                }
            });
        }

        // Launched with all_caps, the email field upper-cases what it is given.
        if (getIntent().hasExtra("all_caps")) {
            email.setInputType(InputType.TYPE_CLASS_TEXT);
            email.setFilters(new InputFilter[] { new InputFilter.AllCaps() });
        }

        // Launched with no_spaces, the email field removes every space, as a card number field may. With
        // lose_a_key as well, a key is lost too.
        if (getIntent().hasExtra("no_spaces")) {
            email.setInputType(InputType.TYPE_CLASS_TEXT);
            email.addTextChangedListener(new TextWatcher() {
                @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) { }
                @Override public void onTextChanged(CharSequence s, int start, int before, int count) { }
                @Override public void afterTextChanged(Editable s) {
                    for (int i = s.length() - 1; i >= 0; i--) if (s.charAt(i) == ' ') s.delete(i, i + 1);
                }
            });
        }

        // Launched with minimum, the email field holds a number of at least 10: below that it shows 10 again.
        if (getIntent().hasExtra("minimum")) {
            email.setInputType(InputType.TYPE_CLASS_NUMBER);
            email.addTextChangedListener(new TextWatcher() {
                @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) { }
                @Override public void onTextChanged(CharSequence s, int start, int before, int count) { }
                @Override public void afterTextChanged(Editable s) {
                    if (s.length() > 0 && s.length() < 9 && Integer.parseInt(s.toString()) >= 10) return;
                    s.replace(0, s.length(), "10");
                    Selection.setSelection(s, s.length());
                }
            });
            email.setText("10");
        }

        // Launched with composer, the email field sends what stands before a line break; with tags, it
        // makes a tag of what stands before a comma. Both say how many they have taken and keep the rest.
        final String separator = getIntent().hasExtra("composer") ? "\n" : getIntent().hasExtra("tags") ? "," : null;
        if (separator != null) {
            email.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
            email.addTextChangedListener(new TextWatcher() {
                private int taken;

                @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) { }
                @Override public void onTextChanged(CharSequence s, int start, int before, int count) { }
                @Override public void afterTextChanged(Editable s) {
                    int at = s.toString().lastIndexOf(separator);
                    if (at < 0) return;
                    status.setText((separator.equals(",") ? "Tags: " : "Sent ") + ++taken);
                    s.delete(0, at + 1);
                }
            });
        }

        Button signIn = new Button(this);
        signIn.setId(R.id.sign_in);
        signIn.setText("Sign in");
        signIn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                String who = email.getText().toString().trim();
                status.setText(who.isEmpty() ? "Email is required" : "Welcome, " + who);
            }
        });

        // Opens a second screen that is slow to start and to draw.
        Button details = new Button(this);
        details.setId(R.id.details);
        details.setText("Details");
        details.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { startActivity(new Intent(MainActivity.this, DetailsActivity.class)); }
        });

        // Sign in sits right under the field, so the soft keyboard never covers it.
        root.addView(title);
        root.addView(email);
        root.addView(signIn);
        root.addView(status);
        root.addView(remember);
        root.addView(notifications);
        root.addView(help);
        root.addView(code);
        root.addView(details);

        // A screen that is never idle by itself: a count that changes ten times a second.
        if (getIntent().hasExtra("ticking")) {
            final TextView ticks = new TextView(this);
            root.addView(ticks);
            ticks.post(new Runnable() {
                private int count;

                @Override public void run() {
                    ticks.setText(String.valueOf(count++));
                    ticks.postDelayed(this, 100);
                }
            });
        }

        // Shows each intent extra with its type, for the launch_app args test. Below everything, so it
        // moves nothing.
        Bundle extras = getIntent().getExtras();
        if (extras != null) {
            StringBuilder got = new StringBuilder();
            for (String key : new TreeSet<>(extras.keySet())) {
                Object value = extras.get(key);
                if (value == null) continue;
                got.append(key).append(':').append(value.getClass().getSimpleName()).append('=').append(value).append('\n');
            }
            TextView launched = new TextView(this);
            launched.setId(R.id.launched);
            launched.setText(got.toString().trim());
            root.addView(launched);
        }
        if (noFocus) root.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);
        setContentView(root);

        // apollosample://get?url=<http url> requests it and shows the status, so a test can see the
        // app's traffic go through network capture (packages/runner/src/network-capture.device.test.ts).
        Uri link = getIntent().getData();
        if (link != null && "get".equals(link.getHost()) && link.getQueryParameter("url") != null) {
            get(link.getQueryParameter("url"), status);
        }
    }

    private static void get(final String url, final TextView status) {
        new Thread(new Runnable() {
            @Override public void run() {
                String result;
                try {
                    HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
                    connection.setConnectTimeout(20000);
                    connection.setReadTimeout(20000);
                    result = "GET " + connection.getResponseCode();
                    connection.disconnect();
                } catch (Exception e) {
                    result = "GET failed: " + e.getClass().getSimpleName();
                }
                final String shown = result;
                status.post(new Runnable() {
                    @Override public void run() { status.setText(shown); }
                });
            }
        }).start();
    }
}
