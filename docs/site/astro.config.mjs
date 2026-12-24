// @ts-check
import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";

// AICodeReviewer documentation site.
//
// Routing strategy: every locale is URL-prefixed for a symmetric structure.
//   English  -> /en/...
//   简体中文  -> /zh-cn/...
// `defaultLocale: "en"` only controls UI-string fallback and language detection,
// it does NOT make English a root (non-prefixed) locale.
//
// Deployment target: GitHub Pages custom domain at
//   https://aicr.atframe.work/
// `site` is the public origin. Do not set `base` while publishing at the
// custom domain root; `public/CNAME` carries the domain into gh-pages.

export default defineConfig({
  site: "https://aicr.atframe.work",
  server: {
    // Bind dev and preview to the IPv4 loopback, not `localhost`. When the
    // system resolver returns ::1 first (Windows default), Astro's default
    // `localhost` host produces an IPv6-only listener on [::1] — unreachable
    // wherever the IPv6 loopback stack is broken (seen on Hyper-V/WSL
    // workstations: LISTENING on [::1] yet every connect is refused), so the
    // printed http://localhost:4321 URL never opens. 127.0.0.1 exists on every
    // platform and browsers still reach it via the `localhost` name. Pass
    // `--host` on the CLI to expose the server on the LAN when needed.
    host: "127.0.0.1",
  },
  integrations: [
    starlight({
      title: "AICodeReviewer",
      logo: { src: "./src/assets/brand-mark.svg", alt: "" },
      defaultLocale: "en",
      locales: {
        en: {
          label: "English",
          lang: "en",
        },
        "zh-cn": {
          label: "简体中文",
          lang: "zh-CN",
        },
      },
      sidebar: [
        {
          label: "Getting Started",
          translations: { "zh-CN": "快速上手" },
          items: [
            {
              slug: "start/quick-start",
              translations: { "zh-CN": "快速上手" },
            },
            {
              slug: "start/docker-compose",
              translations: { "zh-CN": "Docker Compose 部署" },
            },
            {
              slug: "start/first-webhook",
              translations: { "zh-CN": "第一个 Webhook 评审" },
            },
            {
              slug: "start/dry-run",
              translations: { "zh-CN": "Dry-run 评审" },
            },
            {
              slug: "start/dashboard",
              translations: { "zh-CN": "Dashboard 与日志" },
            },
          ],
        },
        {
          label: "Configuration",
          translations: { "zh-CN": "配置" },
          items: [
            {
              slug: "configuration/overview",
              translations: { "zh-CN": "配置总览" },
            },
            {
              slug: "configuration/authentication",
              translations: { "zh-CN": "认证与密钥" },
            },
            {
              slug: "configuration/llm",
              translations: { "zh-CN": "LLM 提供商与模型" },
            },
            {
              slug: "configuration/agent",
              translations: { "zh-CN": "Agent 与沙箱" },
            },
            {
              slug: "configuration/outputs",
              translations: { "zh-CN": "输出通道与路由" },
            },
            {
              slug: "configuration/storage",
              translations: { "zh-CN": "存储" },
            },
            {
              slug: "configuration/queue",
              translations: { "zh-CN": "队列与重试" },
            },
          ],
        },
        {
          label: "Deployment",
          translations: { "zh-CN": "部署" },
          items: [
            {
              slug: "deployment/docker",
              translations: { "zh-CN": "Docker 部署" },
            },
            {
              slug: "deployment/podman",
              translations: { "zh-CN": "Podman / Rootless" },
            },
            {
              slug: "deployment/operations",
              translations: { "zh-CN": "运维与安全" },
            },
          ],
        },
        {
          label: "Integrations",
          translations: { "zh-CN": "集成" },
          items: [
            { slug: "integrations/slack", translations: { "zh-CN": "Slack" } },
            { slug: "integrations/discord", translations: { "zh-CN": "Discord" } },
            { slug: "integrations/telegram", translations: { "zh-CN": "Telegram" } },
            {
              slug: "integrations/vcs-providers",
              translations: { "zh-CN": "VCS 提供商" },
            },
            {
              slug: "integrations/agent-adapters",
              translations: { "zh-CN": "迁移旧 Agent" },
            },
            {
              slug: "integrations/output-channels",
              translations: { "zh-CN": "输出通道" },
            },
            {
              slug: "integrations/im-bots",
              translations: { "zh-CN": "IM 机器人" },
            },
            {
              slug: "integrations/mcp-tools",
              translations: { "zh-CN": "MCP 工具" },
            },
          ],
        },
        {
          label: "Reference",
          translations: { "zh-CN": "参考" },
          items: [
            { slug: "reference/cli", translations: { "zh-CN": "CLI 命令" } },
            {
              slug: "reference/config-fields",
              translations: { "zh-CN": "配置字段参考" },
            },
            {
              slug: "reference/template-variables",
              translations: { "zh-CN": "模板变量" },
            },
          ],
        },
        {
          label: "Troubleshooting",
          translations: { "zh-CN": "排障" },
          items: [
            { slug: "troubleshooting", translations: { "zh-CN": "常见问题" } },
          ],
        },
        {
          label: "Development",
          translations: { "zh-CN": "开发" },
          items: [
            { slug: "development", translations: { "zh-CN": "贡献指南" } },
            {
              slug: "development/plugin-sdk",
              translations: { "zh-CN": "插件 SDK 与平台架构" },
            },
          ],
        },
      ],
      customCss: ["./src/styles/custom.css"],
      // Load brand webfonts per locale (Latin-only for English, CJK from a
      // China-friendly CDN for Simplified Chinese). See src/components/Head.astro.
      components: {
        Head: "./src/components/Head.astro",
      },
      // Starlight >= 0.33 expects `social` as an array of link items.
      social: [
        {
          label: "GitHub",
          icon: "github",
          href: "https://github.com/atframework/AICodeReviewer",
        },
      ],
      // Social preview image (Open Graph / Twitter). Starlight always emits
      // `twitter:card: summary_large_image` but never generates an image, so
      // point both standards at the committed public/og-image.png.
      // validate-seo.mjs guards the URL, the file, and its 1200x630 size.
      head: [
        {
          tag: "link",
          attrs: {
            rel: "apple-touch-icon",
            sizes: "180x180",
            href: "/apple-touch-icon.png",
          },
        },
        {
          tag: "link",
          attrs: {
            rel: "icon",
            type: "image/png",
            sizes: "32x32",
            href: "/favicon-32.png",
          },
        },
        {
          tag: "meta",
          attrs: {
            property: "og:image",
            content: "https://aicr.atframe.work/og-image.png",
          },
        },
        { tag: "meta", attrs: { property: "og:image:width", content: "1200" } },
        { tag: "meta", attrs: { property: "og:image:height", content: "630" } },
        {
          tag: "meta",
          attrs: {
            property: "og:image:alt",
            content:
              "AICodeReviewer — self-hosted AI code review orchestration service",
          },
        },
        {
          tag: "meta",
          attrs: {
            name: "twitter:image",
            content: "https://aicr.atframe.work/og-image.png",
          },
        },
        {
          tag: "meta",
          attrs: {
            name: "twitter:image:alt",
            content:
              "AICodeReviewer — self-hosted AI code review orchestration service",
          },
        },
      ],
    }),
  ],
});
