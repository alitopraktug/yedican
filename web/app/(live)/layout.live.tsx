import { connection } from "next/server";
import { LivePanel } from "@/components/panel";
import { Top } from "@/components/top";

export default async function LiveLayout({ children }: { children: React.ReactNode }) {
  await connection(); // the address is read when a page is requested, not when the panel is built
  return (
    <>
      <Top home="/" />
      <LivePanel apiUrl={process.env.YEDICAN_API_URL ?? "http://127.0.0.1:8000"}>
        <main>{children}</main>
      </LivePanel>
    </>
  );
}
