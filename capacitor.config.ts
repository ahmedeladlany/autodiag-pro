import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.eladlany.autodiag',
  appName: 'AutoDiag Pro',
  webDir: 'www',
  backgroundColor: '#07090e',
  ios: {
    // iPhone Safari has no Web Bluetooth; the native app uses CoreBluetooth
    // via @capacitor-community/bluetooth-le instead. These Info.plist keys
    // are added by `npx cap add ios` + the manual step in README.md.
    contentInset: 'always',
  },
  server: {
    // The app is fully offline-capable (single-file HTML + embedded photos).
    androidScheme: 'https',
  },
  plugins: {
    // No plugin-specific config needed; Bluetooth permission strings live
    // in ios/App/App/Info.plist (see README.md).
  },
};

export default config;
