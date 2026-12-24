/**
 * Connectors: well-known remote MCP servers a user can add with one click. Those
 * that need an account ask the user to sign in on the service's own page.
 *
 * `npm run check:directory` asks each URL whether it answers, with no credentials.
 */
export interface DirectoryConnector {
  id: string;
  name: string;
  url: string;
  transport: "streamable-http" | "sse";
  category: "code" | "work" | "data" | "business" | "design" | "docs";
  description: string;
  /** "open" needs no account; "token" has no sign-in page an app can use by itself, so the user pastes an access token. Else: signing in. */
  access?: "open" | "token";
  /** Where the user creates that token, and how. */
  tokenUrl?: string;
  tokenHelp?: string;
}

export const CONNECTOR_DIRECTORY: DirectoryConnector[] = [
  { id: "github", name: "GitHub", url: "https://api.githubcopilot.com/mcp/", transport: "streamable-http", category: "code", access: "token", tokenUrl: "https://github.com/settings/personal-access-tokens/new", tokenHelp: "GitHub has no sign-in page for apps like this one. Create a fine-grained token, choose the repositories and what may be done with them, and paste it here.", description: "Repositories, issues and pull requests" },
  { id: "sentry", name: "Sentry", url: "https://mcp.sentry.dev/mcp", transport: "streamable-http", category: "code", description: "Errors and performance issues" },
  { id: "vercel", name: "Vercel", url: "https://mcp.vercel.com", transport: "streamable-http", category: "code", description: "Projects, deployments and logs" },
  { id: "netlify", name: "Netlify", url: "https://netlify-mcp.netlify.app/mcp", transport: "streamable-http", category: "code", description: "Sites and deployments" },
  { id: "render", name: "Render", url: "https://mcp.render.com/mcp", transport: "streamable-http", category: "code", access: "token", tokenUrl: "https://dashboard.render.com/u/settings#api-keys", tokenHelp: "Create an API key in your Render account settings and paste it here.", description: "Services, databases and logs" },
  { id: "cloudflare", name: "Cloudflare Docs", url: "https://docs.mcp.cloudflare.com/mcp", transport: "streamable-http", category: "docs", access: "open", description: "Search Cloudflare's documentation" },
  { id: "supabase", name: "Supabase", url: "https://mcp.supabase.com/mcp", transport: "streamable-http", category: "data", description: "Databases, tables and functions" },
  { id: "neon", name: "Neon", url: "https://mcp.neon.tech/mcp", transport: "streamable-http", category: "data", description: "Serverless Postgres" },
  { id: "prisma", name: "Prisma", url: "https://mcp.prisma.io/mcp", transport: "streamable-http", category: "data", description: "Managed Postgres and schema tools" },
  { id: "huggingface", name: "Hugging Face", url: "https://huggingface.co/mcp", transport: "streamable-http", category: "data", access: "open", description: "Models, datasets and Spaces" },
  { id: "linear", name: "Linear", url: "https://mcp.linear.app/mcp", transport: "streamable-http", category: "work", description: "Issues and projects" },
  { id: "notion", name: "Notion", url: "https://mcp.notion.com/mcp", transport: "streamable-http", category: "work", description: "Pages and databases" },
  { id: "atlassian", name: "Jira and Confluence", url: "https://mcp.atlassian.com/v1/mcp", transport: "streamable-http", category: "work", description: "Tickets and wiki pages" },
  { id: "asana", name: "Asana", url: "https://mcp.asana.com/v2/mcp", transport: "streamable-http", category: "work", access: "token", description: "Tasks and projects" },
  { id: "monday", name: "monday.com", url: "https://mcp.monday.com/mcp", transport: "streamable-http", category: "work", description: "Boards and items" },
  { id: "box", name: "Box", url: "https://mcp.box.com", transport: "streamable-http", category: "work", access: "token", description: "Files and folders" },
  { id: "intercom", name: "Intercom", url: "https://mcp.intercom.com/mcp", transport: "streamable-http", category: "business", description: "Customer conversations" },
  { id: "stripe", name: "Stripe", url: "https://mcp.stripe.com", transport: "streamable-http", category: "business", description: "Customers, payments and billing" },
  { id: "paypal", name: "PayPal", url: "https://mcp.paypal.com/mcp", transport: "streamable-http", category: "business", description: "Invoices and transactions" },
  { id: "square", name: "Square", url: "https://mcp.squareup.com/sse", transport: "sse", category: "business", description: "Payments and orders" },
  { id: "figma", name: "Figma", url: "https://mcp.figma.com/mcp", transport: "streamable-http", category: "design", description: "Designs and components" },
  { id: "canva", name: "Canva", url: "https://mcp.canva.com/mcp", transport: "streamable-http", category: "design", description: "Create and edit designs" },
  { id: "postman", name: "Postman", url: "https://mcp.postman.com/minimal", transport: "streamable-http", category: "code", description: "API collections and tests" },
  { id: "context7", name: "Context7", url: "https://mcp.context7.com/mcp", transport: "streamable-http", category: "docs", access: "open", description: "Up-to-date library documentation" },
  { id: "deepwiki", name: "DeepWiki", url: "https://mcp.deepwiki.com/mcp", transport: "streamable-http", category: "docs", access: "open", description: "Ask about any public GitHub repository" },
  { id: "microsoft-learn", name: "Microsoft Learn", url: "https://learn.microsoft.com/api/mcp", transport: "streamable-http", category: "docs", access: "open", description: "Microsoft's official documentation" },

  // Work and communication
  { id: "slack", name: "Slack", url: "https://mcp.slack.com/mcp", transport: "streamable-http", category: "work", access: "token", description: "Channels, messages and search" },
  { id: "clickup", name: "ClickUp", url: "https://mcp.clickup.com/mcp", transport: "streamable-http", category: "work", description: "Tasks, docs and goals" },
  { id: "miro", name: "Miro", url: "https://mcp.miro.com/mcp", transport: "streamable-http", category: "work", description: "Boards, sticky notes and diagrams" },
  { id: "whimsical", name: "Whimsical", url: "https://mcp.whimsical.com/mcp", transport: "streamable-http", category: "work", description: "Flowcharts, wireframes and docs" },
  { id: "tldraw", name: "tldraw", url: "https://mcp.tldraw.com/mcp", transport: "streamable-http", category: "work", access: "token", description: "Whiteboards and sketches" },
  { id: "granola", name: "Granola", url: "https://mcp.granola.ai/mcp", transport: "streamable-http", category: "work", description: "Meeting notes" },
  { id: "zapier", name: "Zapier", url: "https://mcp.zapier.com/api/mcp/mcp", transport: "streamable-http", category: "work", description: "Automations across thousands of apps" },
  { id: "zendesk", name: "Zendesk", url: "https://mcp.zendesk.com/mcp", transport: "streamable-http", category: "work", access: "token", description: "Support tickets and help centre" },
  { id: "freshdesk", name: "Freshdesk", url: "https://mcp.freshdesk.com/mcp", transport: "streamable-http", category: "work", access: "token", description: "Support tickets" },

  // Engineering and operations
  { id: "datadog", name: "Datadog", url: "https://mcp.datadoghq.com/api/unstable/mcp-server/mcp", transport: "streamable-http", category: "code", description: "Logs, monitors and dashboards" },
  { id: "grafana", name: "Grafana", url: "https://mcp.grafana.com/mcp", transport: "streamable-http", category: "code", description: "Dashboards, alerts and incident context" },
  { id: "honeycomb", name: "Honeycomb", url: "https://mcp.honeycomb.io/mcp", transport: "streamable-http", category: "code", description: "Traces and queries" },
  { id: "pagerduty", name: "PagerDuty", url: "https://mcp.pagerduty.com/mcp", transport: "streamable-http", category: "code", access: "token", description: "Incidents and on-call schedules" },
  { id: "semgrep", name: "Semgrep", url: "https://mcp.semgrep.ai/mcp", transport: "streamable-http", category: "code", description: "Static analysis findings" },
  { id: "buildkite", name: "Buildkite", url: "https://mcp.buildkite.com/mcp", transport: "streamable-http", category: "code", description: "Pipelines and builds" },
  { id: "trigger", name: "Trigger.dev", url: "https://mcp.trigger.dev/mcp", transport: "streamable-http", category: "code", description: "Background jobs and runs" },
  { id: "launchdarkly", name: "LaunchDarkly", url: "https://mcp.launchdarkly.com/mcp", transport: "streamable-http", category: "code", description: "Feature flags and experiments" },
  { id: "clerk", name: "Clerk", url: "https://mcp.clerk.com/mcp", transport: "streamable-http", category: "code", access: "open", description: "Authentication and users" },
  { id: "globalping", name: "Globalping", url: "https://mcp.globalping.dev/mcp", transport: "streamable-http", category: "code", description: "Ping, DNS and HTTP checks from anywhere" },
  { id: "jam", name: "Jam", url: "https://mcp.jam.dev/mcp", transport: "streamable-http", category: "code", description: "Bug recordings and console logs" },

  // Data and analytics
  { id: "airtable", name: "Airtable", url: "https://mcp.airtable.com/mcp", transport: "streamable-http", category: "data", description: "Bases, tables and records" },
  { id: "mongodb", name: "MongoDB", url: "https://mcp.mongodb.com/mcp", transport: "streamable-http", category: "data", access: "token", description: "Collections and queries" },
  { id: "clickhouse", name: "ClickHouse", url: "https://mcp.clickhouse.cloud/mcp", transport: "streamable-http", category: "data", description: "Analytics database and SQL" },
  { id: "singlestore", name: "SingleStore", url: "https://mcp.singlestore.com/mcp", transport: "streamable-http", category: "data", access: "token", description: "Distributed SQL database" },
  { id: "elastic", name: "Elastic", url: "https://mcp.elastic.co/mcp", transport: "streamable-http", category: "data", access: "token", description: "Search indexes and documents" },
  { id: "hex", name: "Hex", url: "https://app.hex.tech/mcp", transport: "streamable-http", category: "data", description: "Notebooks and data apps" },
  { id: "tinybird", name: "Tinybird", url: "https://mcp.tinybird.co/mcp", transport: "streamable-http", category: "data", access: "token", description: "Real-time analytics APIs" },
  { id: "apify", name: "Apify", url: "https://mcp.apify.com/", transport: "streamable-http", category: "data", description: "Run scrapers and crawl sites" },
  { id: "amplitude", name: "Amplitude", url: "https://mcp.amplitude.com/mcp", transport: "streamable-http", category: "business", description: "Product analytics" },
  { id: "mixpanel", name: "Mixpanel", url: "https://mcp.mixpanel.com/mcp", transport: "streamable-http", category: "business", description: "Product analytics" },
  { id: "posthog", name: "PostHog", url: "https://mcp.posthog.com/mcp", transport: "streamable-http", category: "business", description: "Product analytics and session replays" },
  { id: "braze", name: "Braze", url: "https://mcp.braze.com/mcp", transport: "streamable-http", category: "business", description: "Customer messaging and campaigns" },
  { id: "klaviyo", name: "Klaviyo", url: "https://mcp.klaviyo.com/mcp", transport: "streamable-http", category: "business", description: "Email and SMS marketing" },
  { id: "ramp", name: "Ramp", url: "https://mcp.ramp.com/mcp", transport: "streamable-http", category: "business", description: "Spend, cards and expenses" },

  // Design and content
  { id: "framer", name: "Framer", url: "https://mcp.framer.com/mcp", transport: "streamable-http", category: "design", description: "Sites and pages" },
  { id: "wix", name: "Wix", url: "https://mcp.wix.com/mcp", transport: "streamable-http", category: "design", description: "Sites and content" },
  { id: "gamma", name: "Gamma", url: "https://mcp.gamma.app/mcp", transport: "streamable-http", category: "design", description: "Presentations and docs" },
  { id: "excalidraw", name: "Excalidraw", url: "https://mcp.excalidraw.com/mcp", transport: "streamable-http", category: "design", access: "open", description: "Hand-drawn diagrams" },
  { id: "sanity", name: "Sanity", url: "https://mcp.sanity.io/mcp", transport: "streamable-http", category: "docs", description: "Content lake and documents" },
  { id: "contentful", name: "Contentful", url: "https://mcp.contentful.com/mcp", transport: "streamable-http", category: "docs", description: "Content entries and assets" },
  { id: "storyblok", name: "Storyblok", url: "https://mcp.storyblok.com/mcp", transport: "streamable-http", category: "docs", access: "open", description: "Headless CMS content" },

  // Research and search
  { id: "exa", name: "Exa", url: "https://mcp.exa.ai/mcp", transport: "streamable-http", category: "docs", access: "open", description: "Neural web search" },
  { id: "tavily", name: "Tavily", url: "https://mcp.tavily.com/mcp", transport: "streamable-http", category: "docs", description: "Search built for agents" },
  { id: "firecrawl", name: "Firecrawl", url: "https://mcp.firecrawl.dev/mcp", transport: "streamable-http", category: "docs", access: "open", description: "Crawl and read any site as text" },
];
