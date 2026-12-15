// app.json is the config; this only adds what comes from the build's environment.
// Google sign-in on iOS needs its reversed iOS client id as a URL scheme. Without
// EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID the plugin gets no scheme and the app hides the button on iOS.
const GOOGLE = '@react-native-google-signin/google-signin';

module.exports = ({ config }) => {
  const iosClientId = process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID;
  if (!iosClientId) return config;
  const iosUrlScheme = iosClientId.split('.').reverse().join('.');
  return {
    ...config,
    plugins: config.plugins.map((p) => (p === GOOGLE ? [GOOGLE, { iosUrlScheme }] : p)),
  };
};
