describe('LocaliOSTest', () => {
    it('[testNameHere]', myTest)
 })
 // Explicit wait: resolve the element and wait until it is displayed (waitforTimeout in wdio.conf.js) before acting.
 async function find(selector) {
   const el = await $(selector);
   await el.waitForDisplayed();
   return el;
 }
 async function myTest() {
   // [BEGIN_DEMO_STEPS]
   // Use case: log in to the ExperiBank sample app and send a payment to Switzerland.
   // Expected outcome: the payment is confirmed and the app is back on its home screen.
   const username = await find('~usernameTextField');
   await username.setValue('company');  // Enter the user name -> expect: the field holds it
   const password = await find('~passwordTextField');
   await password.setValue('company');  // Enter the password (the report records typed text: use a test-only account) -> expect: the field holds it
   const loginButton = await find('~loginButton');
   await loginButton.click();  // Log in -> expect: the home screen with Make Payment
   const makePaymentButton = await find('~makePaymentButton');
   await makePaymentButton.click();  // Open Make Payment -> expect: the payment form
   const phoneNumber = await find('~phoneTextField');
   await phoneNumber.setValue('0541234567');  // Enter the phone number -> expect: the field holds it
   const name = await find('~nameTextField');
   await name.setValue('Jon Snow');  // Enter the payee name -> expect: the field holds it
   const amount = await find('~amountTextField');
   await amount.setValue('50');  // Enter the amount -> expect: the field holds it
   const countryButton = await find('~countryButton');
   await countryButton.click();  // Open the country list -> expect: the list of countries
   const country = await find('~Switzerland');
   await country.click();  // Pick Switzerland -> expect: the form shows Switzerland
   const sendPaymentButton = await find('~sendPaymentButton');
   await sendPaymentButton.click();  // Send the payment -> expect: a confirmation dialog
   const yesButton = await find('~Yes');
   await yesButton.click();  // Confirm the payment -> expect: back on the home screen
   // [END_DEMO_STEPS]
 }
 