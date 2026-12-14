/**
 * Vue Application Entry Point (web)
 */

import { createApp } from "vue";
import { createPinia } from "pinia";
import { createVuetify } from "vuetify";
import { zhHans } from "vuetify/locale";
import * as vuetifyComponents from "vuetify/components";
import * as vuetifyDirectives from "vuetify/directives";
import "vuetify/styles";
import "@mdi/font/css/materialdesignicons.css";
import "katex/dist/katex.min.css";
import App from "./App.vue";
import router from "./router";
import "./assets/styles/main.css";

const vuetify = createVuetify({
  components: { ...vuetifyComponents },
  directives: { ...vuetifyDirectives },
  locale: {
    locale: "zhHans",
    fallback: "zhHans",
    messages: { zhHans },
  },
  defaults: {
    global: {
      ripple: false,
    },
    VTextField: {
      variant: "outlined",
      density: "comfortable",
      color: "primary",
    },
    VTextarea: {
      variant: "outlined",
      density: "comfortable",
      color: "primary",
    },
    VSelect: {
      variant: "outlined",
      density: "comfortable",
      color: "primary",
    },
    VBtn: {
      variant: "text",
      color: "primary",
    },
    VSwitch: {
      color: "primary",
      density: "comfortable",
    },
    VCard: {
      variant: "elevated",
    },
    VTabs: {
      color: "primary",
    },
  },
  theme: {
    defaultTheme: "light",
    themes: {
      light: {
        colors: {
          background: "#fcfbf8",
          surface: "#ffffff",
          "surface-variant": "#f0f3ee",
          primary: "#206252",
          "primary-darken-1": "#154c40",
          secondary: "#425a53",
          "secondary-darken-1": "#233f35",
          error: "#a13e30",
          success: "#368967",
          warning: "#f59e0b",
          "on-background": "#203831",
          "on-surface": "#203831",
          "on-surface-variant": "#425a53",
          "on-primary": "#ffffff",
          "border-color": "#e1e6df",
        },
      },
    },
  },
});

const app = createApp(App);

app.use(createPinia());
app.use(router);
app.use(vuetify);

app.mount("#app");
