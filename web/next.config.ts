import type { NextConfig } from "next";

// YEDICAN_SITE is the address of the public site, for example https://name.github.io/yedican. It is made of plain files:
// the start page and the recorded runs. Files that end in .live.tsx need a server, those in .site.tsx are for the site.
const site = process.env.YEDICAN_SITE ? new URL(process.env.YEDICAN_SITE) : null;

const nextConfig: NextConfig = {
  reactStrictMode: true,
  output: site ? "export" : process.env.STANDALONE ? "standalone" : undefined, // standalone: for the container image
  pageExtensions: site ? ["site.tsx", "tsx"] : ["live.tsx", "tsx"],
  basePath: site ? site.pathname.replace(/\/$/, "") : "",
  trailingSlash: Boolean(site),
};

export default nextConfig;
