const { Router } = require("express");
const healthRoutes = require("./health");
const askPcoRoutes = require("./askPco");
const espeesRoutes = require("./espees");
const pcdlRoutes = require("./pcdl");
const pcdlGamificationRoutes = require("./pcdl_gamification");
const pcdlLibraryRoutes = require("./pcdl_library");
const pcdlSocialRoutes = require("./pcdl_social");
const pcdlQuizRoutes = require("./pcdl_quizzes");
const pcdlDailyRoutes = require("./pcdl_daily");
const kingsspaceRoutes = require("./kingsspace");
const ceflixRoutes = require("./ceflix");
const nmtRoutes = require("./nmt");
const nmmRoutes = require("./nmm");
const pcdlAffiliateRoutes = require("./pcdl_affiliate");
const kingsPresenterRoutes = require("./kingspresenter");
const espeesTutorialsRoutes = require("./espees_tutorials");
const loveworldExpoRoutes = require("./loveworld_expo");
const midnightPartyRoutes = require("./midnight_party");

module.exports = function buildRoutes(deps) {
  const router = Router();

  // Global auth/header/CORS middleware can also live in server.js
  router.use(healthRoutes(deps));
  router.use(askPcoRoutes(deps));
  router.use(espeesRoutes(deps));
  router.use(pcdlRoutes(deps));
  router.use(pcdlGamificationRoutes(deps));
  router.use(pcdlLibraryRoutes(deps));
  router.use(pcdlSocialRoutes(deps));
  router.use(pcdlQuizRoutes(deps));
  router.use(pcdlDailyRoutes(deps));
  router.use(kingsspaceRoutes(deps));
  router.use(ceflixRoutes(deps));
  router.use(nmtRoutes(deps));
  router.use(nmmRoutes(deps));
  router.use(pcdlAffiliateRoutes(deps));
  router.use(kingsPresenterRoutes(deps));
  router.use(espeesTutorialsRoutes(deps));
  router.use(loveworldExpoRoutes(deps));
  router.use(midnightPartyRoutes(deps));

  return router;
};
