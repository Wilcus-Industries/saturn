import { createAuthClient } from "better-auth/react";

// same origin as the page, so no baseURL
export const authClient = createAuthClient();
