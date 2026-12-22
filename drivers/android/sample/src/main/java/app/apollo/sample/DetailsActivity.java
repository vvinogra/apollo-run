// Tiny app under test for the on-device CI jobs; see drivers/android/sample/build.gradle.kts.
package app.apollo.sample;

import android.app.Activity;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Rect;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.TextView;

import java.util.Random;

/**
 * A second screen that opens slowly, like a real one that loads its content: it takes a moment to
 * start and another to draw. The noise makes its screenshot many times larger than the main
 * screen's, so a device test can tell from the size alone which screen a screenshot shows.
 */
public class DetailsActivity extends Activity {
    private static final long START_MS = 200;
    private static final long FIRST_DRAW_MS = 150;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        SystemClock.sleep(START_MS);
        FrameLayout root = new FrameLayout(this);
        root.addView(new NoiseView(this));
        TextView title = new TextView(this);
        title.setId(R.id.details_title);
        title.setText("Details screen");
        title.setTextSize(24);
        title.setBackgroundColor(0xFFFFFFFF);
        root.addView(title, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.CENTER));
        setContentView(root);
    }

    private static class NoiseView extends View {
        private static final int SIZE = 128;
        private final Bitmap noise = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888);
        private boolean drawn;

        NoiseView(Context context) {
            super(context);
            int[] pixels = new int[SIZE * SIZE];
            Random random = new Random(1);
            for (int i = 0; i < pixels.length; i++) pixels[i] = 0xFF000000 | random.nextInt(0x1000000);
            noise.setPixels(pixels, 0, SIZE, 0, 0, SIZE, SIZE);
        }

        @Override
        protected void onDraw(Canvas canvas) {
            if (!drawn) SystemClock.sleep(FIRST_DRAW_MS);
            drawn = true;
            canvas.drawBitmap(noise, null, new Rect(0, 0, getWidth(), getHeight()), null);
        }
    }
}
