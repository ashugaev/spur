import { SessionBackLink } from "@/components/SessionHeader";
import styles from "./SessionHeader.module.css";

const row = "flex items-center gap-2 px-3.5 min-[744px]:px-[var(--session-inset)]";
const rule = "border-b border-[var(--color-border-default)]";
const phone = "min-[744px]:hidden";

function Bar({ width, strong = false }: { width: string; strong?: boolean }) {
  return (
    <span
      className={`loader-skeleton block max-w-full ${
        strong ? "h-3 bg-[var(--color-border-subtle)]" : "h-2.5 bg-[var(--color-hover-overlay)]"
      }`}
      style={{ width }}
    />
  );
}

function Lines({ widths }: { widths: string[] }) {
  return widths.map((width, index) => <Bar key={index} width={width} />);
}

export function SessionLoading({ projectId }: { projectId?: string }) {
  return (
    <>
      <header className="shrink-0">
        <div className={styles.row}>
          <div className={`${styles.crumb} w-full`}>
            <SessionBackLink projectId={projectId} />
            <Bar strong width="min(48%, 270px)" />
          </div>
        </div>
      </header>
      <div role="status" aria-label="Loading session">
        <div aria-hidden="true" aria-busy="true">
          <div className={`${phone} ${row} h-10`}>
            <Lines widths={["72px", "88px", "42px"]} />
          </div>
          <div className="flex h-[43px] items-center gap-[22px] px-3.5 min-[744px]:h-8 min-[744px]:px-[var(--session-inset)]">
            <Lines widths={["27%", "21%", "19%"]} />
          </div>
          <div
            className={`${row} h-12 border-y border-[var(--color-border-default)] bg-[var(--color-bg-surface)] min-[744px]:h-[50px]`}
          >
            <Bar width="84px" />
          </div>
          <div className={phone}>
            <div className={`flex h-[45px] items-center gap-1.5 px-3 ${rule}`}>
              <Lines widths={["56px", "70px", "48px"]} />
              <div className="ml-auto w-11 shrink-0">
                <Bar width="100%" />
              </div>
            </div>
            <div className={`${row} ${rule} h-[53px] justify-around`}>
              <Lines widths={["16%", "13%", "18%", "17%"]} />
            </div>
            <div className={`${row} ${rule} h-11`}>
              <Lines widths={["32px", "50%"]} />
            </div>
            <div className="p-4">
              <Bar strong width="52px" />
              <div className="my-5 grid gap-2.5">
                <Lines widths={["96%", "88%", "93%", "62%"]} />
              </div>
              {["46%", "38%", "56%"].map((width) => (
                <div
                  key={width}
                  className="flex h-11 items-center gap-[26px] border-t border-[var(--color-border-subtle)]"
                >
                  <Bar strong width="16%" />
                  <Bar width={width} />
                </div>
              ))}
            </div>
          </div>
          <div
            className={`${styles.workspace} mt-4 hidden gap-4 min-[744px]:grid lg:grid-cols-[minmax(0,1fr)_280px]`}
          >
            <div>
              <div
                className={`${rule} flex h-[37px] items-center gap-6 bg-[var(--color-bg-surface)] px-4`}
              >
                <Lines widths={["76px", "54px", "68px", "57px"]} />
              </div>
              <div className="mt-[30px] mb-6 flex h-[clamp(218px,38vh,416px)] flex-col gap-9 border border-[var(--color-border-default)] px-[18px] py-[22px]">
                <div className="grid w-[76%] gap-3">
                  <Bar strong width="76px" />
                  <Lines widths={["94%", "62%"]} />
                </div>
                <div className="ml-auto grid w-3/5 justify-items-end gap-3">
                  <Bar strong width="58px" />
                  <Lines widths={["87%", "72%"]} />
                </div>
              </div>
              <Bar strong width="78px" />
              <div className="mt-4 h-[100px] border border-[var(--color-border-default)] px-3.5 py-[18px]">
                <Bar width="32%" />
              </div>
            </div>
            <div className="hidden lg:block">
              {[
                ["52px", "91%", "68%"],
                ["108px", "78%", "56%"],
                ["92px", "86%", "66%"],
              ].map(([title, ...lines]) => (
                <div key={title} className={`${rule} grid gap-3 py-4`}>
                  <Bar strong width={title} />
                  <Lines widths={lines} />
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
