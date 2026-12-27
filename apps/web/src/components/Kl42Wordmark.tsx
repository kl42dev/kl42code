import { PRODUCT_NAME, PRODUCT_ENDORSEMENT } from "@t3tools/shared/brand";
import icon from "../../../../assets/kl42/light/code-icon.svg";
export function Kl42Wordmark({ onBackdrop = false }: { readonly onBackdrop?: boolean }) {
  return (
    <span
      className={`inline-flex items-center gap-2 whitespace-nowrap ${onBackdrop ? "text-white" : "text-foreground"}`}
    >
      <img src={icon} alt="" className="size-5" />
      <span className="font-medium">{PRODUCT_NAME}</span>
      <small className={onBackdrop ? "text-white/70" : "text-muted-foreground"}>
        {PRODUCT_ENDORSEMENT}
      </small>
    </span>
  );
}
