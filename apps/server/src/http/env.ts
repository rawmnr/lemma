import type { z } from "zod";
import type { accountSummarySchema } from "@lemma/contracts";

export interface SessionUser {
  id: string;
  name: string;
  email: string;
  role: "admin" | "learner";
  banned: boolean;
  createdAt?: Date | string;
}

export type AccountSummary = z.infer<typeof accountSummarySchema>;

export type AppEnv = {
  Variables: {
    user: SessionUser;
  };
};
