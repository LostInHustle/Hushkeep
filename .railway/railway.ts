import { defineRailway, project, service, volume } from "railway/iac";

export default defineRailway(() => {
  const storage = volume("hushkeep", { region: "us-west2", sizeMB: 5120 });
  const web = service("hushkeep", {
    build: { builder: "DOCKERFILE", dockerfilePath: "Dockerfile" },
    start: "npm start",
    healthcheck: "/api/health",
    healthcheckTimeout: 30,
    replicas: 1,
    env: {
      NODE_ENV: "production",
      PORT: "8068",
      DATA_DIR: "/data",
      TRUST_PROXY: "1",
    },
    volumeMounts: { "/data": storage },
  });
  return project("Hushkeep", {
    resources: [web, storage],
    variables: { ignore: ["RAILWAY_*"] },
  });
});
