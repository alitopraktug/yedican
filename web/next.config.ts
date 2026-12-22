import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  output: process.env.STANDALONE ? "standalone" : undefined, // for the container image: only the files it needs
};

export default nextConfig;
