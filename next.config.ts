import type { NextConfig } from "next";
import path from "path";
import { version as appVersion } from "./package.json";

const nextConfig: NextConfig = {
  // Configuración para Netlify
  output: 'standalone',

  env: {
    NEXT_PUBLIC_APP_VERSION: appVersion,
    // Solo previews: el commit queda fijado en el build. Si no está definida, Next la omite.
    HS_PREVIEW_COMMIT: process.env.HS_PREVIEW_COMMIT,
  },
  
  // Especificar el directorio raíz del proyecto para evitar warnings de múltiples lockfiles
  outputFileTracingRoot: path.join(__dirname),
  
  // Optimizaciones de imagen
  images: {
    domains: [
      's3.amazonaws.com',
      'cloudfront.net',
      'lh3.googleusercontent.com', // Google OAuth
      'graph.facebook.com', // Facebook OAuth
      'dgalywyr863hv.cloudfront.net', // Si usas CloudFront
    ],
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '*.s3.*.amazonaws.com',
      },
      {
        protocol: 'https',
        hostname: '*.cloudfront.net',
      },
    ],
  },

  // Configuración de variables de entorno
  experimental: {
    serverActions: {
      allowedOrigins: ['*'],
      bodySizeLimit: '4mb',
    },
  },
};

export default nextConfig;
