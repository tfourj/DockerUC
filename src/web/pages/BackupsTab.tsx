import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Field } from "@/components/common";
import { ConfirmAction } from "@/components/confirm";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { useAction } from "@/lib/mutations";
import type { BackupsResponse, BackupStorage } from "@/lib/types";

const INVALIDATE = [["backups"]];
const EMPTY = { endpoint: "", region: "", bucket: "", accessKeyId: "", keep: 3 };

function StorageForm({ storage }: { storage: BackupStorage | null }) {
  const [form, setForm] = useState({ ...(storage ?? EMPTY), secretAccessKey: "" });
  const save = useAction(() => api.put("/backups/storage", form), {
    invalidate: INVALIDATE,
    success: "Storage works and is saved",
  });
  const remove = useAction(() => api.delete("/backups/storage"), {
    invalidate: INVALIDATE,
    success: "Storage removed",
  });
  const text = (key: "endpoint" | "region" | "bucket" | "accessKeyId") => ({
    id: `storage-${key}`,
    value: form[key],
    onChange: (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value }),
    autoComplete: "off",
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(undefined);
      }}
    >
      <Card>
        <CardContent className="grid items-start gap-4 sm:grid-cols-2">
          <Field
            label="S3 endpoint"
            htmlFor="storage-endpoint"
            help="Empty for AWS. Your servers must reach it too"
          >
            <Input {...text("endpoint")} placeholder="https://s3.example.com" />
          </Field>
          <Field label="Region" htmlFor="storage-region">
            <Input {...text("region")} placeholder="us-east-1" />
          </Field>
          <Field label="Bucket" htmlFor="storage-bucket">
            <Input {...text("bucket")} required />
          </Field>
          <Field label="Keep per project" htmlFor="storage-keep" help="Backups made by hand stay until you delete them">
            <Input
              id="storage-keep"
              type="number"
              min={1}
              max={100}
              value={form.keep}
              onChange={(e) => setForm({ ...form, keep: Number(e.target.value) })}
              required
            />
          </Field>
          <Field label="Access key ID" htmlFor="storage-accessKeyId">
            <Input {...text("accessKeyId")} required />
          </Field>
          <Field label="Secret access key" htmlFor="storage-secret">
            <Input
              id="storage-secret"
              type="password"
              value={form.secretAccessKey}
              onChange={(e) => setForm({ ...form, secretAccessKey: e.target.value })}
              placeholder={storage ? "Saved, leave empty to keep" : undefined}
              required={!storage}
              autoComplete="new-password"
            />
          </Field>
        </CardContent>
        <CardFooter className="gap-2">
          <Button type="submit" disabled={save.isPending}>
            {save.isPending ? "Testing" : "Test and save"}
          </Button>
          {storage && (
            <ConfirmAction
              title="Remove the storage?"
              description="Backups stay in the bucket, but cannot be made or restored until you add it again."
              confirmLabel="Remove"
              destructive
              onConfirm={() => remove.mutateAsync(undefined)}
              trigger={
                <Button type="button" variant="outline">
                  Remove
                </Button>
              }
            />
          )}
        </CardFooter>
      </Card>
    </form>
  );
}

/** The S3 storage for backups. */
export function BackupsTab() {
  const { data } = useQuery({ queryKey: ["backups"], queryFn: () => api.get<BackupsResponse>("/backups") });
  if (!data) return <Skeleton className="h-64" />;
  const { storage } = data;
  // A new key resets the form once the storage was added or removed.
  return <StorageForm key={storage ? "saved" : "new"} storage={storage} />;
}
