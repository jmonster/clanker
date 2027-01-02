const { withEntitlementsPlist } = require("expo/config-plugins");

module.exports = function withoutIosPersonalTeamCapabilities(config) {
  return withEntitlementsPlist(config, (modConfig) => {
    delete modConfig.modResults["com.apple.developer.applesignin"];
    if (process.env.CLANKER_DUO === "1") {
      delete modConfig.modResults["com.apple.developer.associated-domains"];
    } else {
      delete modConfig.modResults["aps-environment"];
      delete modConfig.modResults["com.apple.security.application-groups"];
    }
    return modConfig;
  });
};
