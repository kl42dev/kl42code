import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { AndroidConfig, compileModsAsync, XML } from "expo/config-plugins";
import type { ExpoConfig } from "expo/config";
import { withAndroidManifestUpdate } from "expo-alternate-app-icons/plugin/build/android/withAndroidManifestUpdate";
import { afterEach, describe, expect, it } from "vite-plus/test";

import withAndroidLauncherAliasFilters from "./withAndroidLauncherAliasFilters.cjs";

const MANIFEST = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:name=".MainApplication">
    <activity android:name=".MainActivity" android:exported="true">
      <intent-filter>
        <action android:name="android.intent.action.MAIN"/>
        <category android:name="android.intent.category.LAUNCHER"/>
      </intent-filter>
      <intent-filter>
        <action android:name="android.intent.action.SEND"/>
        <category android:name="android.intent.category.DEFAULT"/>
        <data android:mimeType="*/*"/>
      </intent-filter>
    </activity>
  </application>
</manifest>`;

const projectRoots: string[] = [];

afterEach(() => {
  for (const root of projectRoots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

type IntentFilter = NonNullable<AndroidConfig.Manifest.ManifestActivity["intent-filter"]>[number];

const describeFilter = (filter: IntentFilter) => ({
  actions: filter.action?.map((action) => action.$["android:name"]) ?? [],
  categories: filter.category?.map((category) => category.$["android:name"]) ?? [],
  hosts: filter.data?.map((data) => data.$["android:host"]) ?? [],
});

const LAUNCHER = {
  actions: ["android.intent.action.MAIN"],
  categories: ["android.intent.category.LAUNCHER"],
  hosts: [],
};

describe("withAndroidLauncherAliasFilters", () => {
  it("keeps App Links on MainActivity only, with each icon alias a plain launcher", async () => {
    const projectRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "launcher-aliases-"));
    projectRoots.push(projectRoot);
    const manifestPath = NodePath.join(projectRoot, "android/app/src/main/AndroidManifest.xml");
    NodeFS.mkdirSync(NodePath.dirname(manifestPath), { recursive: true });
    NodeFS.writeFileSync(manifestPath, MANIFEST);

    let config: ExpoConfig = withAndroidLauncherAliasFilters({
      name: "T3 Code",
      slug: "t3code",
      android: {
        intentFilters: [
          {
            action: "VIEW",
            autoVerify: true,
            data: [{ scheme: "https", host: "app.t3.codes", pathPrefix: "/threads/" }],
            category: ["BROWSABLE", "DEFAULT"],
          },
        ],
      },
    });
    config = withAndroidManifestUpdate(config, ["Metal", "Glass"]);
    // Prebuild adds Expo's intent filters after app plugins, so their mod runs first.
    config = AndroidConfig.IntentFilters.withAndroidIntentFilters(config);
    await compileModsAsync(config, { projectRoot, platforms: ["android"] });

    const manifest = (await XML.parseXMLAsync(
      NodeFS.readFileSync(manifestPath, "utf8"),
    )) as AndroidConfig.Manifest.AndroidManifest;
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
    const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(manifest);

    expect(mainActivity["intent-filter"]?.map(describeFilter)).toEqual([
      {
        actions: ["android.intent.action.SEND"],
        categories: ["android.intent.category.DEFAULT"],
        hosts: [undefined],
      },
      {
        actions: ["android.intent.action.VIEW"],
        categories: ["android.intent.category.BROWSABLE", "android.intent.category.DEFAULT"],
        hosts: ["app.t3.codes"],
      },
    ]);
    expect(
      application["activity-alias"]?.map((alias) => ({
        name: alias.$?.["android:name"],
        enabled: alias.$?.["android:enabled"],
        filters: alias["intent-filter"]?.map(describeFilter),
      })),
    ).toEqual([
      { name: ".MainActivityDefault", enabled: "true", filters: [LAUNCHER] },
      { name: ".MainActivityMetal", enabled: "false", filters: [LAUNCHER] },
      { name: ".MainActivityGlass", enabled: "false", filters: [LAUNCHER] },
    ]);
  });
});
