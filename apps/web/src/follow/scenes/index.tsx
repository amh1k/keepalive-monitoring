import type { ComponentType } from "react";
import type { StepId } from "../round";
import type { SceneProps } from "./scene";
import { Alert } from "./Alert";
import { Answers } from "./Answers";
import { Body } from "./Body";
import { Cities } from "./Cities";
import { Dns } from "./Dns";
import { Batch, Due } from "./Schedule";
import { Streak } from "./Streak";
import { Request } from "./Request";
import { Tcp } from "./Tcp";
import { Tls } from "./Tls";
import { Vote } from "./Vote";

/** The drawing of each step. */
export const SCENE: Record<StepId, ComponentType<SceneProps>> = {
  due: Due, batch: Batch, cities: Cities, dns: Dns, tcp: Tcp, tls: Tls, request: Request, body: Body, answers: Answers, vote: Vote, streak: Streak, alert: Alert,
};
