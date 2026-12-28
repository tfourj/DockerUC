import { Logo } from "@/components/Logo";

export function Brand() {
  return (
    <div className="flex items-center gap-2 px-2">
      <div className="bg-primary text-primary-foreground grid size-8 place-items-center rounded-lg">
        <Logo className="size-4" />
      </div>
      <span className="text-lg font-semibold tracking-tight">DockerUC</span>
    </div>
  );
}
