import { cva } from "class-variance-authority";
import type { ComponentProps } from "react";

const styles = cva("mb-btn", {
  variants: {
    variant: {
      primary: "mb-primary",
      icon: "mb-icon",
      link: "mb-link",
      outline: "mb-outline",
    },
  },
  defaultVariants: { variant: "outline" },
});
export function Button({
  variant,
  ...props
}: ComponentProps<"button"> & {
  variant?: "primary" | "icon" | "link" | "outline";
}) {
  return (
    <button
      type="button"
      title={props["aria-label"]}
      className={styles({ variant })}
      {...props}
    />
  );
}
