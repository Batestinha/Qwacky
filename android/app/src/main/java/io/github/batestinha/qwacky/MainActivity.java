package io.github.batestinha.qwacky;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(RawHttpPlugin.class);
        registerPlugin(SecretStorePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
