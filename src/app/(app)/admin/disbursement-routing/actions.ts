"use server";
import { revalidatePath } from "next/cache";
import { requireUser } from "../../../_lib/auth";
import { toActionError, type ActionState } from "../../../_lib/action";
import { addPdoRule, createZone, endPdoRule, renameZone, retireZone, setCentralOfficer, setOfficerZone, setTwoLevelEnabled, setZoneStates } from "@/server/domain/disbursement-routing";

const s = (fd: FormData, k: string) => String(fd.get(k) ?? "");
const done = (message: string): ActionState => {
  revalidatePath("/admin/disbursement-routing");
  return { ok: true, message, nonce: Date.now() };
};

export async function setCentralAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  try {
    const central = s(fd, "central") === "1";
    await setCentralOfficer(ctx, { staffId: s(fd, "staffId"), central, reason: s(fd, "reason") });
    return done(central ? "Added to the central team." : "Removed from the central team.");
  } catch (e) {
    return toActionError(e);
  }
}

export async function addPdoRuleAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  try {
    await addPdoRule(ctx, { kind: s(fd, "kind"), value: s(fd, "value"), staffId: s(fd, "staffId"), reason: s(fd, "reason") });
    return done("Rule added. It applies to the next request that reaches the Pre-disbursement Officer.");
  } catch (e) {
    return toActionError(e);
  }
}

export async function endPdoRuleAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  try {
    await endPdoRule(ctx, { id: s(fd, "id"), reason: s(fd, "reason") });
    return done("Rule ended. Requests already with that officer stay with them.");
  } catch (e) {
    return toActionError(e);
  }
}

export async function setTwoLevelAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  try {
    const enabled = s(fd, "enabled") === "1";
    await setTwoLevelEnabled(ctx, { enabled, reason: s(fd, "reason") });
    return done(enabled ? "Two-level disbursement is on for requests reaching Disbursement Officer 1 from now." : "Two-level disbursement is off for new requests. Requests already in it finish the two-level steps.");
  } catch (e) {
    return toActionError(e);
  }
}

export async function zoneAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  try {
    const op = s(fd, "op");
    const reason = s(fd, "reason");
    if (op === "create") {
      await createZone(ctx, { name: s(fd, "name"), reason });
      return done("Zone created. Add its states next.");
    }
    if (op === "rename") {
      await renameZone(ctx, { id: s(fd, "id"), name: s(fd, "name"), reason });
      return done("Zone renamed.");
    }
    if (op === "states") {
      await setZoneStates(ctx, { id: s(fd, "id"), states: fd.getAll("states").map(String), reason });
      return done("States saved. They apply to the next disbursement step assigned.");
    }
    if (op === "retire") {
      await retireZone(ctx, { id: s(fd, "id"), reason });
      return done("Zone retired.");
    }
    if (op === "officer") {
      await setOfficerZone(ctx, { staffId: s(fd, "staffId"), zoneId: s(fd, "zoneId"), reason });
      return done("Officer's zone saved.");
    }
    return { ok: false, error: "Unknown change.", nonce: Date.now() };
  } catch (e) {
    return toActionError(e);
  }
}
