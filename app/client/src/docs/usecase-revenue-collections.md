## Revenue & Collections

For credit and collections teams: see who's falling behind, and steer them
to assistance before it comes to disconnection.

### In the app

- **Find payment-stressed customers.** Ask the Map below, then save the
  result as a focus group from the top bar. It appears in
  [My Focus Groups](app:my-focus-groups) with its figures and the SQL that
  defines it, and you can add notes there.
- **Check one customer.** Their drawer shows bills, payments and any
  assistance they're enrolled in.

### Try in Ask the Map

- [Show me the customers who are payment-stressed, as dots on the map](<ask:Show me the customers who are payment-stressed, as dots on the map>)
- [Which customers are payment-stressed and have filed 2 or more complaints in the last 90 days?](<ask:Which customers are payment-stressed and have filed 2 or more complaints in the last 90 days?>)
- [How many customers are enrolled in LIHEAP?](<ask:How many customers are enrolled in LIHEAP?>)

### The data behind it

- Bills and payments:
  [fact_customer_billing](ws:table/fact_customer_billing),
  [fact_payment_history](ws:table/fact_payment_history)
- Assistance: [fact_assistance_enrollment](ws:table/fact_assistance_enrollment)
  (LIHEAP, payment plans, critical care)
- The payment-stress flag on [dim_customer](ws:table/dim_customer)
