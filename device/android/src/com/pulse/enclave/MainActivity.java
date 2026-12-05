package com.pulse.enclave;

import android.app.Activity;
import android.os.Bundle;
import android.widget.TextView;

/** Stub for Task 0; full FaceID-style dark-telemetry UI owned by feature/android-ui. */
public class MainActivity extends Activity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        TextView tv = new TextView(this);
        tv.setText("Pulse OS Enclave (" + BuildConfig.DEVICE_ID + ")");
        setContentView(tv);
    }
}
