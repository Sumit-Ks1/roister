import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@roister/shared", "@roister/core"],
  poweredByHeader: false,
  reactStrictMode: true,
};

export default nextConfig;
