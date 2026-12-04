// wdio v7 is required for Appium Grid projects: it sends the desiredCapabilities session format that Appium Grid reads.
// Do NOT upgrade to wdio v9 and do NOT run 'npm init wdio' (it installs v9 by default).
exports.config = {
    runner: 'local',
    hostname: '[Enter Instance HOST here]',
    protocol: 'https',
    port: 443,
    path: '/wd/hub',
    specs: ['./test/specs/AndroidNative.js'],
    exclude: [],
    // Parallel runs: each spec file gets its own device session — raise this to the number of workers you want
    // (check the project's maxDevelopmentLicense and free matching devices first) and split tests across spec files.
    maxInstances: 1,
    capabilities: [{
        platformName: 'ANDROID',
        'digitalai:testName': '[Enter Test Name here]',
        'digitalai:accessKey': '[Enter Your Access key here]',
        // Use appium: prefix — wdio v7 client validator requires W3C-format capabilities.
        // The platform accepts them via the desiredCapabilities fallback wdio sends automatically.
        'appium:app': '[APP_CLOUD_REF]',
        'appium:appPackage': '[APP_PACKAGE]',
        'appium:appActivity': '[APP_ACTIVITY]',
        'digitalai:deviceQuery': "@os='android' and @category='[Enter PHONE/TABLET here]'",
        // wdio 7's validator rejects these unprefixed too ("Invalid or unsupported WebDriver capabilities").
        'appium:autoDismissAlerts': true,
        // Grants every permission the app declares at install; remove it to test the permission prompts themselves.
        'appium:autoGrantPermissions': true,
        // System-level overlays (charging dialog, USB prompt) are NOT caught by autoDismissAlerts.
        // To clear them, run in an afterTest hook (the object is the ONE execute argument — not wrapped in an array):
        //   browser.execute('mobile: shell', {command: 'am', args: ['broadcast', '-a', 'android.intent.action.CLOSE_SYSTEM_DIALOGS']})
        // or, where the cloud does not enable the adb_shell feature: browser.execute('mobile: broadcast', {action: 'android.intent.action.CLOSE_SYSTEM_DIALOGS'})
    }],
    logLevel: 'info',
    bail: 0,
    // Native apps on a device farm need longer than the wdio default: the first $() races app install + launch.
    waitforTimeout: 45000,
    connectionRetryTimeout: 120000,
    connectionRetryCount: 3,
    framework: 'mocha',
    reporters: ['spec'],
    mochaOpts: {
        ui: 'bdd',
        timeout: 180000,
    },
    afterSession: function (config, capabilities) {
        const reportUrl = capabilities['digitalai:reportUrl'];
        const reportTestId = capabilities['digitalai:reportTestId'];
        if (reportUrl) console.log('Report URL:', reportUrl);
        if (reportTestId) console.log('Report Test ID:', reportTestId);
    },
}
