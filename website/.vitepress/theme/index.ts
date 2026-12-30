import DefaultTheme from "vitepress/theme";
import EnvTabs from "./EnvTabs.vue";

export default {
  extends: DefaultTheme,
  enhanceApp({ app }) {
    app.component("EnvTabs", EnvTabs);
  },
};
