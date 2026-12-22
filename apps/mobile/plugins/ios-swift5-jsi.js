// iOS release builds: Xcode 26.2 and 26.3 reject expo-modules-jsi 58 in Swift 6 language mode
// ("JavaScriptObject.swift:946: sending 'slot' risks causing data races"; the code already marks
// it nonisolated(unsafe) and runs it synchronously). Compile that one pod in Swift 5 mode, where the
// check is a warning. Remove once expo-modules-jsi builds clean on the CI Xcode.
const fs = require('node:fs');
const path = require('node:path');
const { withDangerousMod } = require('expo/config-plugins');

const MARK = '# ios-swift5-jsi';
const SNIPPET = `    ${MARK}
    installer.pods_project.targets.each do |t|
      next unless t.name.start_with?('ExpoModulesJSI')
      t.build_configurations.each { |c| c.build_settings['SWIFT_VERSION'] = '5.0' }
      puts "ios-swift5-jsi: #{t.name} -> Swift 5"
    end
`;

module.exports = (config) =>
  withDangerousMod(config, [
    'ios',
    (cfg) => {
      const file = path.join(cfg.modRequest.platformProjectRoot, 'Podfile');
      let src = fs.readFileSync(file, 'utf8');
      if (!src.includes(MARK)) {
        // At the end of post_install, after react_native_post_install has set its own settings.
        const start = src.indexOf('post_install do |installer|');
        const close = start < 0 ? -1 : src.indexOf('\n  end\n', start);
        if (close < 0) throw new Error('ios-swift5-jsi: no post_install block in Podfile');
        src = src.slice(0, close + 1) + SNIPPET + src.slice(close + 1);
        fs.writeFileSync(file, src);
      }
      return cfg;
    },
  ]);
