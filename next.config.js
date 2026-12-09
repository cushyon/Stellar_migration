// The build reads the same variables as src/config/networkConfig.ts, with the same testnet defaults.
const network = process.env.NEXT_PUBLIC_STELLAR_NETWORK || "testnet";
const rpcUrl = process.env.NEXT_PUBLIC_SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org";
const indexerUrl = process.env.NEXT_PUBLIC_INDEXER_URL || "http://localhost:8080";
const development = process.env.NODE_ENV === "development";

function origin(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

// Next.js puts inline scripts in each page, and the wallet kit and the charts set inline styles.
const policy = [
  ["default-src", "'self'"],
  ["script-src", "'self'", "'unsafe-inline'", ...(development ? ["'unsafe-eval'"] : [])],
  ["style-src", "'self'", "'unsafe-inline'"],
  // Wallet icons of the kit.
  ["img-src", "'self'", "data:", "blob:", "https://stellar.creit.tech"],
  ["font-src", "'self'"],
  [
    "connect-src",
    "'self'",
    origin(rpcUrl),
    origin(indexerUrl),
    ...(network === "mainnet" ? [] : ["https://friendbot.stellar.org"]),
    ...(development ? ["ws:"] : []),
  ],
  // Albedo signs some requests in a hidden frame.
  ["frame-src", "https://albedo.link"],
  ["worker-src", "'self'", "blob:"],
  ["object-src", "'none'"],
  ["base-uri", "'self'"],
  ["form-action", "'self'"],
  ["frame-ancestors", "'none'"],
]
  .map((directive) => directive.filter(Boolean).join(" "))
  .join("; ");

// Report-only on a testnet build: the browser reports a violation in the console and blocks nothing.
const policyHeader = network === "mainnet" ? "Content-Security-Policy" : "Content-Security-Policy-Report-Only";

const securityHeaders = [
  { key: policyHeader, value: policy },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
  // Albedo and xBull sign in a popup that answers to this page.
  { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Lint runs with `pnpm lint`, not in the build.
  eslint: {
    ignoreDuringBuilds: true,
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  // The header logo links to /vaults, and no page lives there.
  async redirects() {
    return [{ source: "/vaults", destination: "/vaults/cushion", permanent: false }];
  },
  webpack: (config, { isServer }) => {
    if (!isServer) {
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        tls: false,
        net: false,
        dgram: false,
        dns: false,
      };
    }
    return config;
  },
};

module.exports = nextConfig;
