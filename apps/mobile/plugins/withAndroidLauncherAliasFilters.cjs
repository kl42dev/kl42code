const { AndroidConfig, withAndroidManifest } = require("expo/config-plugins");

// expo-alternate-app-icons copies android.intentFilters onto every launcher alias, so a thread
// App Link would match both MainActivity and the enabled alias. Aliases only launch the app.
// List this plugin before expo-alternate-app-icons: mods run in reverse, so this one runs last.

function isLauncherFilter(filter) {
  return (
    filter.action?.some((action) => action.$["android:name"] === "android.intent.action.MAIN") &&
    filter.category?.some(
      (category) => category.$["android:name"] === "android.intent.category.LAUNCHER",
    )
  );
}

module.exports = function withAndroidLauncherAliasFilters(config) {
  return withAndroidManifest(config, (nextConfig) => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(nextConfig.modResults);
    for (const alias of application["activity-alias"] ?? []) {
      if (alias.$["android:targetActivity"] !== ".MainActivity") continue;
      alias["intent-filter"] = (alias["intent-filter"] ?? []).filter(isLauncherFilter);
    }
    return nextConfig;
  });
};
